require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { v4: uuidv4 } = require('uuid');
const QRCode = require('qrcode');
const { Web3 } = require('web3');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const MORALIS_API_KEY = process.env.MORALIS_API_KEY;
const WEBHOOK_BASE_URL = process.env.WEBHOOK_BASE_URL;
const CHAIN_ID = '0xaa36a7'; // Ethereum Sepolia
const STREAMS_BASE = 'https://api.moralis-streams.com';
const DATA_API_BASE = 'https://deep-index.moralis.io/api/v2.2';

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// --- In-memory stores ---
const payments = new Map();   // paymentId -> { walletAddress, amountEth, amountWei, status, txHash, streamId, createdAt }
const streams = new Map();    // walletAddress (lowercase) -> streamId
const sseClients = new Map(); // paymentId -> [res]

// --- Helpers ---
function moralisFetch(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: {
      'accept': 'application/json',
      'Content-Type': 'application/json',
      'X-API-Key': MORALIS_API_KEY,
      ...options.headers,
    },
  });
}

function ethToWei(eth) {
  const web3 = new Web3();
  return web3.utils.toWei(eth.toString(), 'ether');
}

function sendSSE(paymentId, data) {
  const clients = sseClients.get(paymentId) || [];
  const message = `data: ${JSON.stringify(data)}\n\n`;
  clients.forEach(res => res.write(message));
}

// --- Stream Management ---
async function getOrCreateStream(walletAddress) {
  const addr = walletAddress.toLowerCase();

  // 1. Check local cache
  if (streams.has(addr)) {
    console.log(`[Stream] Reusing cached stream for ${addr}`);
    return streams.get(addr);
  }

  // 2. Check existing Moralis streams for one tagged with our payment system
  const listRes = await moralisFetch(`${STREAMS_BASE}/streams/evm?limit=100`);
  const listData = await listRes.json();

  if (listData.result) {
    for (const stream of listData.result) {
      if (stream.tag === 'crypto-payments' && stream.status === 'active') {
        // Check if this address is already on this stream
        const addrRes = await moralisFetch(
          `${STREAMS_BASE}/streams/evm/${stream.id}/address?limit=100`
        );
        const addrData = await addrRes.json();
        const hasAddress = addrData.result?.some(
          a => a.address.toLowerCase() === addr
        );

        if (hasAddress) {
          console.log(`[Stream] Found existing stream ${stream.id} with address ${addr}`);
          streams.set(addr, stream.id);
          return stream.id;
        }

        // Stream exists but doesn't have this address — add it
        console.log(`[Stream] Adding ${addr} to existing stream ${stream.id}`);
        const addRes = await moralisFetch(
          `${STREAMS_BASE}/streams/evm/${stream.id}/address`,
          { method: 'POST', body: JSON.stringify({ address: addr }) }
        );

        if (addRes.ok) {
          streams.set(addr, stream.id);
          return stream.id;
        }
      }
    }
  }

  // 3. Create a new stream
  console.log(`[Stream] Creating new stream for ${addr}`);
  const webhookUrl = `https://${WEBHOOK_BASE_URL}/webhook`;

  const createRes = await moralisFetch(`${STREAMS_BASE}/streams/evm`, {
    method: 'PUT',
    body: JSON.stringify({
      webhookUrl,
      description: 'Crypto payment monitoring',
      tag: 'crypto-payments',
      chainIds: [CHAIN_ID],
      includeNativeTxs: true,
      includeContractLogs: false,
      includeInternalTxs: false,
      allAddresses: false,
    }),
  });

  if (!createRes.ok) {
    const err = await createRes.text();
    throw new Error(`Failed to create stream: ${err}`);
  }

  const streamData = await createRes.json();
  const streamId = streamData.id;
  console.log(`[Stream] Created stream ${streamId}`);

  // Add the address to the new stream
  const addRes = await moralisFetch(
    `${STREAMS_BASE}/streams/evm/${streamId}/address`,
    { method: 'POST', body: JSON.stringify({ address: addr }) }
  );

  if (!addRes.ok) {
    const err = await addRes.text();
    throw new Error(`Failed to add address to stream: ${err}`);
  }

  streams.set(addr, streamId);
  return streamId;
}

// --- Routes ---

// Create a payment
app.post('/api/payment', async (req, res) => {
  try {
    const { walletAddress, amountEth } = req.body;

    if (!walletAddress || !amountEth) {
      return res.status(400).json({ error: 'walletAddress and amountEth are required' });
    }

    if (!Web3.utils.isAddress(walletAddress)) {
      return res.status(400).json({ error: 'Invalid Ethereum address' });
    }

    const amountWei = ethToWei(amountEth);
    const paymentId = uuidv4();

    // Set up stream monitoring
    const streamId = await getOrCreateStream(walletAddress);

    // Generate QR code with ethereum: URI
    const ethUri = `ethereum:${walletAddress}?value=${amountWei}`;
    const qrDataUrl = await QRCode.toDataURL(ethUri, { width: 300, margin: 2 });

    const payment = {
      id: paymentId,
      walletAddress: walletAddress.toLowerCase(),
      amountEth: parseFloat(amountEth),
      amountWei,
      status: 'waiting',
      txHash: null,
      streamId,
      createdAt: Date.now(),
    };

    payments.set(paymentId, payment);

    console.log(`[Payment] Created ${paymentId} — ${amountEth} ETH to ${walletAddress}`);

    res.json({
      paymentId,
      walletAddress: payment.walletAddress,
      amountEth: payment.amountEth,
      amountWei,
      qrCode: qrDataUrl,
      status: payment.status,
    });
  } catch (err) {
    console.error('[Payment] Error creating payment:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Get payment status
app.get('/api/payment/:id', (req, res) => {
  const payment = payments.get(req.params.id);
  if (!payment) return res.status(404).json({ error: 'Payment not found' });
  res.json(payment);
});

// SSE endpoint for live updates
app.get('/api/payment/:id/sse', (req, res) => {
  const paymentId = req.params.id;
  const payment = payments.get(paymentId);
  if (!payment) return res.status(404).json({ error: 'Payment not found' });

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
  });

  // Send current status immediately
  res.write(`data: ${JSON.stringify(payment)}\n\n`);

  if (!sseClients.has(paymentId)) sseClients.set(paymentId, []);
  sseClients.get(paymentId).push(res);

  req.on('close', () => {
    const clients = sseClients.get(paymentId) || [];
    sseClients.set(paymentId, clients.filter(c => c !== res));
  });
});

// Webhook endpoint for Moralis Streams
app.post('/webhook', (req, res) => {
  const body = req.body;

  // Handle test webhook (sent on stream create/update)
  if (!body.streamId || !body.block?.hash) {
    console.log('[Webhook] Test webhook received');
    return res.status(200).json({ message: 'Test webhook OK' });
  }

  const confirmed = body.confirmed;
  const txs = body.txs || [];

  console.log(`[Webhook] Received — ${txs.length} txs, confirmed: ${confirmed}`);

  for (const tx of txs) {
    const toAddr = (tx.toAddress || '').toLowerCase();
    const value = tx.value || '0';

    // Find matching payments for this destination address
    for (const [paymentId, payment] of payments) {
      if (payment.walletAddress !== toAddr) continue;
      if (payment.status === 'complete') continue;

      // Check if the sent value meets the expected amount
      const sentWei = BigInt(value);
      const expectedWei = BigInt(payment.amountWei);

      if (sentWei >= expectedWei) {
        if (confirmed) {
          payment.status = 'complete';
          payment.txHash = tx.hash;
          console.log(`[Payment] ${paymentId} COMPLETE — tx: ${tx.hash}`);
        } else if (payment.status === 'waiting') {
          payment.status = 'detected';
          payment.txHash = tx.hash;
          console.log(`[Payment] ${paymentId} DETECTED — tx: ${tx.hash}`);

          // Move to confirming after a brief delay
          setTimeout(() => {
            if (payment.status === 'detected') {
              payment.status = 'confirming';
              sendSSE(paymentId, payment);
            }
          }, 3000);
        }

        sendSSE(paymentId, payment);
      }
    }
  }

  res.status(200).json({ message: 'Webhook processed' });
});

// Fallback verification using Moralis Wallet API
app.post('/api/verify/:id', async (req, res) => {
  const payment = payments.get(req.params.id);
  if (!payment) return res.status(404).json({ error: 'Payment not found' });

  const { txHash } = req.body;
  if (!txHash && !payment.txHash) {
    return res.status(400).json({ error: 'txHash is required for manual verification' });
  }

  const hash = txHash || payment.txHash;

  try {
    const txRes = await moralisFetch(
      `${DATA_API_BASE}/transaction/${hash}?chain=sepolia`
    );

    if (!txRes.ok) {
      return res.status(404).json({ error: 'Transaction not found on chain' });
    }

    const txData = await txRes.json();

    if (txData.to_address?.toLowerCase() === payment.walletAddress) {
      const sentWei = BigInt(txData.value || '0');
      const expectedWei = BigInt(payment.amountWei);

      if (sentWei >= expectedWei) {
        payment.status = 'complete';
        payment.txHash = hash;
        sendSSE(payment.id, payment);
        console.log(`[Verify] Payment ${payment.id} verified via fallback — tx: ${hash}`);
        return res.json({ verified: true, payment });
      }
    }

    res.json({ verified: false, error: 'Transaction does not match payment' });
  } catch (err) {
    console.error('[Verify] Error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Serve frontend
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// --- Start ---
app.listen(PORT, () => {
  console.log(`Crypto Payment Server running on http://localhost:${PORT}`);
  console.log(`Webhook URL: https://${WEBHOOK_BASE_URL}/webhook`);
  console.log(`Chain: Sepolia (${CHAIN_ID})`);
});
