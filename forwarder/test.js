const crypto = require('crypto');
const handler = require('./api/index.js');

/**
 * Fail-closed security tests for the forwarder.
 * Verifies signature verification, secret protection, and production safety.
 */

// Mock response object
function createMockResponse() {
  const mock = {
    _statusCode: 200,
    _headers: {},
    _body: '',
    
    get statusCode() {
      return this._statusCode;
    },
    
    set statusCode(code) {
      this._statusCode = code;
    },
    
    setHeader(key, value) {
      this._headers[key] = value;
    },
    
    end(data) {
      this._body = data;
    },
    
    getStatus() {
      return this._statusCode;
    },
    
    getHeaders() {
      return this._headers;
    },
    
    getBody() {
      return this._body;
    }
  };
  
  return mock;
}

// Mock request object
function createMockRequest(method, headers = {}, bodyChunks = []) {
  const listeners = {};
  let destroyed = false;
  
  return {
    method,
    headers,
    on: (event, callback) => {
      listeners[event] = callback;
    },
    destroy: () => {
      destroyed = true;
      if (listeners.error) {
        listeners.error(new Error('stream destroyed'));
      }
    },
    _triggerData: () => {
      if (destroyed) return;
      bodyChunks.forEach(chunk => {
        if (!destroyed && listeners.data) {
          listeners.data(Buffer.from(chunk));
        }
      });
    },
    _triggerEnd: () => {
      if (!destroyed && listeners.end) {
        listeners.end();
      }
    }
  };
}

async function testHealthCheck() {
  const req = createMockRequest('GET');
  const res = createMockResponse();
  
  req._triggerEnd();
  
  await handler(req, res);
  
  if (res.statusCode !== 200) {
    throw new Error(`Health check failed: expected 200, got ${res.statusCode}`);
  }
  
  const body = JSON.parse(res.getBody());
  if (!body.ok || body.service !== 'linq-grokbot-text-channel') {
    throw new Error(`Health check body invalid: ${res.getBody()}`);
  }
  
  console.log('✓ Health check test passed');
}

async function testMethodNotAllowed() {
  const req = createMockRequest('PUT');
  const res = createMockResponse();
  
  req._triggerEnd();
  
  await handler(req, res);
  
  if (res.statusCode !== 405) {
    throw new Error(`Expected 405 for PUT, got ${res.statusCode}`);
  }
  
  const body = JSON.parse(res.getBody());
  if (body.error !== 'method_not_allowed') {
    throw new Error(`Expected method_not_allowed error, got ${JSON.stringify(body)}`);
  }
  
  console.log('✓ Method not allowed test passed');
}

async function testFailClosedNoSecretNoBypass() {
  // Fail-closed: No secret configured AND no explicit bypass → 401
  const originalSecret = process.env.LINQ_WEBHOOK_SECRET;
  const originalBypass = process.env.ALLOW_UNSIGNED_WEBHOOKS;
  
  delete process.env.LINQ_WEBHOOK_SECRET;
  delete process.env.ALLOW_UNSIGNED_WEBHOOKS;
  
  try {
    const bodyStr = '{"event_type":"message.received","data":{}}';
    const req = createMockRequest('POST', {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(bodyStr))
    }, [bodyStr]);
    const res = createMockResponse();
    
    // Start handler first (attach listeners), then trigger body events synchronously
    const p = handler(req, res);
    req._triggerData();
    req._triggerEnd();
    await p;
    
    if (res.statusCode !== 401) {
      throw new Error(`Expected 401 for unsigned webhook without bypass, got ${res.statusCode}`);
    }
    
    const body = JSON.parse(res.getBody());
    if (body.error !== 'webhook_signature_required') {
      throw new Error(`Expected webhook_signature_required, got ${JSON.stringify(body)}`);
    }
    
    console.log('✓ Fail-closed (no secret + no bypass) test passed');
  } finally {
    if (originalSecret !== undefined) process.env.LINQ_WEBHOOK_SECRET = originalSecret;
    if (originalBypass !== undefined) process.env.ALLOW_UNSIGNED_WEBHOOKS = originalBypass;
  }
}

async function testInvalidSignature() {
  // Secret set + unsigned/invalid signature → 401
  const originalSecret = process.env.LINQ_WEBHOOK_SECRET;
  process.env.LINQ_WEBHOOK_SECRET = VALID_SECRET;
  
  try {
    const bodyStr = '{"event_type":"message.received","data":{}}';
    const req = createMockRequest('POST', {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(bodyStr))
    }, [bodyStr]);
    const res = createMockResponse();
    
    // Start handler, then trigger body events
    const p = handler(req, res);
    req._triggerData();
    req._triggerEnd();
    await p;
    
    if (res.statusCode !== 401) {
      throw new Error(`Expected 401 for missing signature headers, got ${res.statusCode}`);
    }
    
    const body = JSON.parse(res.getBody());
    if (body.error !== 'invalid_signature') {
      throw new Error(`Expected invalid_signature, got ${JSON.stringify(body)}`);
    }
    
    console.log('✓ Invalid signature test passed');
  } finally {
    if (originalSecret !== undefined) process.env.LINQ_WEBHOOK_SECRET = originalSecret;
    else delete process.env.LINQ_WEBHOOK_SECRET;
  }
}

async function testBypassIgnoredWhenSecretSet() {
  // Secret set + ALLOW_UNSIGNED_WEBHOOKS=1 + invalid sig → still 401
  // Bypass flag does NOT override signature failures when secret is configured
  const originalSecret = process.env.LINQ_WEBHOOK_SECRET;
  const originalBypass = process.env.ALLOW_UNSIGNED_WEBHOOKS;
  
  process.env.LINQ_WEBHOOK_SECRET = VALID_SECRET;
  process.env.ALLOW_UNSIGNED_WEBHOOKS = '1';
  
  try {
    const bodyStr = '{"event_type":"message.received","data":{}}';
    const req = createMockRequest('POST', {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(bodyStr))
    }, [bodyStr]);
    const res = createMockResponse();
    
    // Start handler, then trigger body events
    const p = handler(req, res);
    req._triggerData();
    req._triggerEnd();
    await p;
    
    if (res.statusCode !== 401) {
      throw new Error(`Expected 401 even with bypass flag when secret set, got ${res.statusCode}`);
    }
    
    const body = JSON.parse(res.getBody());
    if (body.error !== 'invalid_signature') {
      throw new Error(`Expected invalid_signature, got ${JSON.stringify(body)}`);
    }
    
    console.log('✓ Bypass ignored when secret set test passed');
  } finally {
    if (originalSecret !== undefined) process.env.LINQ_WEBHOOK_SECRET = originalSecret;
    else delete process.env.LINQ_WEBHOOK_SECRET;
    if (originalBypass !== undefined) process.env.ALLOW_UNSIGNED_WEBHOOKS = originalBypass;
    else delete process.env.ALLOW_UNSIGNED_WEBHOOKS;
  }
}

async function testNoSecretLeakage() {
  // With secret set, unsigned POST → 401 AND body must not contain secret
  const originalUrl = process.env.CURSOR_WEBHOOK_URL;
  const originalKey = process.env.CURSOR_WEBHOOK_KEY;
  const originalSecret = process.env.LINQ_WEBHOOK_SECRET;
  
  process.env.CURSOR_WEBHOOK_URL = 'https://example.com/webhook';
  process.env.CURSOR_WEBHOOK_KEY = 'secret-key-12345';
  process.env.LINQ_WEBHOOK_SECRET = 'whsec_VGVzdFNlY3JldDEyMzQ1Njc4OTA='; // base64
  
  try {
    const bodyStr = '{"event_type":"message.received","data":{}}';
    const req = createMockRequest('POST', {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(bodyStr))
    }, [bodyStr]);
    const res = createMockResponse();
    
    // Start handler, then trigger body events synchronously
    const p = handler(req, res);
    req._triggerData();
    req._triggerEnd();
    await p;
    
    // Must be 401 for missing signature
    if (res.statusCode !== 401) {
      throw new Error(`Expected 401 for unsigned webhook with secret set, got ${res.statusCode}`);
    }
    
    const body = res.getBody();
    
    // Check that secrets are not leaked in response
    if (body.includes('secret-key-12345') || 
        body.includes('whsec_VGVzdFNlY3JldDEyMzQ1Njc4OTA=') ||
        body.includes('VGVzdFNlY3JldDEyMzQ1Njc4OTA=')) {
      throw new Error('Secret leaked in 401 response body!');
    }
    
    console.log('✓ No secret leakage test passed');
  } finally {
    if (originalUrl !== undefined) process.env.CURSOR_WEBHOOK_URL = originalUrl;
    else delete process.env.CURSOR_WEBHOOK_URL;
    if (originalKey !== undefined) process.env.CURSOR_WEBHOOK_KEY = originalKey;
    else delete process.env.CURSOR_WEBHOOK_KEY;
    if (originalSecret !== undefined) process.env.LINQ_WEBHOOK_SECRET = originalSecret;
    else delete process.env.LINQ_WEBHOOK_SECRET;
  }
}

async function testOversizedBodyContentLength() {
  // Request with Content-Length exceeding MAX_BODY_SIZE (256KB) → 413
  const req = createMockRequest('POST', {
    'content-type': 'application/json',
    'content-length': String(300 * 1024) // 300KB
  });
  const res = createMockResponse();
  
  req._triggerEnd();
  
  await handler(req, res);
  
  if (res.statusCode !== 413) {
    throw new Error(`Expected 413 for oversized Content-Length, got ${res.statusCode}`);
  }
  
  const body = JSON.parse(res.getBody());
  if (body.error !== 'payload_too_large') {
    throw new Error(`Expected payload_too_large error, got ${JSON.stringify(body)}`);
  }
  
  console.log('✓ Oversized body (Content-Length) test passed');
}

async function testOversizedBodyStreaming() {
  // Request that exceeds MAX_BODY_SIZE during streaming → 413
  // Omit Content-Length to bypass early check and exercise stream accumulator
  const originalBypass = process.env.ALLOW_UNSIGNED_WEBHOOKS;
  process.env.ALLOW_UNSIGNED_WEBHOOKS = '1'; // Allow unsigned for this test
  
  try {
    // Create a large payload (300KB) that exceeds MAX_BODY_SIZE
    // Omit Content-Length so it hits the stream accumulation path
    const largeChunk = Buffer.alloc(300 * 1024, 'x');
    const req = createMockRequest('POST', {
      'content-type': 'application/json'
      // No content-length header - stream accumulator will catch it
    }, [largeChunk]);
    const res = createMockResponse();
    
    // Start handler, then trigger body events
    const p = handler(req, res);
    req._triggerData();
    req._triggerEnd();
    
    await p;
    
    if (res.statusCode !== 413) {
      throw new Error(`Expected 413 for oversized streaming body, got ${res.statusCode}`);
    }
    
    const body = JSON.parse(res.getBody());
    if (body.error !== 'payload_too_large') {
      throw new Error(`Expected payload_too_large error, got ${JSON.stringify(body)}`);
    }
    
    console.log('✓ Oversized body (streaming) test passed');
  } finally {
    if (originalBypass !== undefined) process.env.ALLOW_UNSIGNED_WEBHOOKS = originalBypass;
    else delete process.env.ALLOW_UNSIGNED_WEBHOOKS;
  }
}

async function testContentLengthMismatch() {
  // Request with Content-Length: 100 but actual body only 7 bytes → 400
  // This reproduces the live issue: curl with -H 'Content-Length: 100' --data-binary '{"a":1}'
  const req = createMockRequest('POST', {
    'content-type': 'application/json',
    'content-length': '100'
  }, ['{"a":1}']);
  const res = createMockResponse();
  
  // Start handler, then trigger body events
  const p = handler(req, res);
  req._triggerData();
  req._triggerEnd();
  
  await p;
  
  if (res.statusCode !== 400) {
    throw new Error(`Expected 400 for Content-Length mismatch, got ${res.statusCode}`);
  }
  
  const body = JSON.parse(res.getBody());
  if (body.error !== 'body_incomplete') {
    throw new Error(`Expected body_incomplete error, got ${JSON.stringify(body)}`);
  }
  
  if (body.expectedBytes !== 100 || body.receivedBytes !== 7) {
    throw new Error(`Expected expectedBytes=100 and receivedBytes=7, got ${JSON.stringify(body)}`);
  }
  
  console.log('✓ Content-Length mismatch (body incomplete) test passed');
}

const VALID_SECRET = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const SENDER = '+15551234567';
const RECEIVED = JSON.stringify({ event_type: 'message.received', data: { sender_handle: { handle: SENDER } } });

function standardHeaders(secret, bodyStr, id) {
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${bodyStr}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` };
}

async function post(headers, bodyStr) {
  const req = createMockRequest('POST', {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(bodyStr)),
    ...headers
  }, [bodyStr]);
  const res = createMockResponse();
  const p = handler(req, res);
  req._triggerData();
  req._triggerEnd();
  await p;
  return res;
}

// Runs fn with env overrides and a fetch spy; restores everything afterwards.
async function withEnv(overrides, fn) {
  const keys = ['LINQ_WEBHOOK_SECRET', 'ALLOW_UNSIGNED_WEBHOOKS', 'REQUIRE_LINQ_SIGNATURE', 'LINQ_SIGNATURE_SCHEME',
    'VERCEL_ENV', 'NODE_ENV', 'CURSOR_WEBHOOK_URL', 'CURSOR_WEBHOOK_KEY', 'ALLOWLIST'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async (...args) => { calls.push(args); return { text: async () => '' }; };
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, {
    CURSOR_WEBHOOK_URL: 'https://example.com/webhook', CURSOR_WEBHOOK_KEY: 'k', ALLOWLIST: SENDER, ...overrides
  });
  try {
    await fn(calls);
  } finally {
    global.fetch = originalFetch;
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function expectStatus(res, status, label) {
  if (res.statusCode !== status) {
    throw new Error(`${label}: expected ${status}, got ${res.statusCode} ${res.getBody()}`);
  }
}

async function testProductionIgnoresAllowUnsigned() {
  await withEnv({ VERCEL_ENV: 'production', ALLOW_UNSIGNED_WEBHOOKS: '1' }, async (calls) => {
    const res = await post({ 'x-forwarded-for': '198.51.100.1' }, RECEIVED);
    expectStatus(res, 401, 'prod + ALLOW_UNSIGNED + no secret');
    if (calls.length !== 0) throw new Error('fetch must not be called');
  });
  console.log('✓ Production ignores ALLOW_UNSIGNED_WEBHOOKS test passed');
}

async function testLegacyOnlySignatureRejected() {
  const legacySecret = 'raw-legacy-secret';
  const legacySig = 'sha256=' + crypto.createHmac('sha256', legacySecret).update(RECEIVED).digest('hex');
  const headers = { 'x-forwarded-for': '198.51.100.2', 'x-webhook-signature': legacySig };
  await withEnv({ LINQ_WEBHOOK_SECRET: legacySecret }, async (calls) => {
    const res = await post(headers, RECEIVED);
    expectStatus(res, 401, 'legacy-only signature under default scheme');
    if (calls.length !== 0) throw new Error('fetch must not be called');
  });
  await withEnv({ LINQ_WEBHOOK_SECRET: legacySecret, LINQ_SIGNATURE_SCHEME: 'legacy' }, async (calls) => {
    expectStatus(await post(headers, RECEIVED), 200, 'legacy signature with LINQ_SIGNATURE_SCHEME=legacy');
    if (calls.length !== 1) throw new Error('explicit legacy scheme should forward');
    // webhook-id is unsigned in legacy mode, so changing it must not bypass event_id dedupe
    const body = JSON.stringify({ ...JSON.parse(RECEIVED), event_id: 'evt_legacy_1' });
    const sig = 'sha256=' + crypto.createHmac('sha256', legacySecret).update(body).digest('hex');
    for (const id of ['a', 'b']) await post({ ...headers, 'x-webhook-signature': sig, 'webhook-id': id }, body);
    if (calls.length !== 2) throw new Error('legacy replay with new webhook-id bypassed dedupe');
  });
  console.log('✓ Legacy-only signature rejected unless configured test passed');
}

async function testMalformedSecretRejected() {
  for (const secret of ['=abc', 'whsec_=abc', 'whsec_', 'whsec_dGVzdHNlY3JldDEyMzQ1', VALID_SECRET + '=']) {
    await withEnv({ LINQ_WEBHOOK_SECRET: secret }, async (calls) => {
      // Signature computed with whatever key Buffer.from would have produced (empty for "=abc")
      const headers = { ...standardHeaders(secret, RECEIVED, `msg_bad_${secret}`), 'x-forwarded-for': '198.51.100.3' };
      const res = await post(headers, RECEIVED);
      expectStatus(res, 401, `malformed secret ${secret}`);
      if (JSON.parse(res.getBody()).reason !== 'invalid_secret_format') throw new Error(`expected invalid_secret_format`);
      if (calls.length !== 0) throw new Error('fetch must not be called');
    });
  }
  console.log('✓ Malformed whsec_ secret rejected test passed');
}

async function testUnsignedFloodDoesNotBlockSignedDelivery() {
  await withEnv({ LINQ_WEBHOOK_SECRET: VALID_SECRET, REQUIRE_LINQ_SIGNATURE: '1' }, async (calls) => {
    const ip = { 'x-forwarded-for': '203.0.113.7' };
    for (let i = 0; i < 100; i++) await post(ip, RECEIVED);
    const res = await post({ ...ip, ...standardHeaders(VALID_SECRET, RECEIVED, 'msg_flood_ok') }, RECEIVED);
    expectStatus(res, 200, 'signed delivery after unsigned flood');
    if (!JSON.parse(res.getBody()).accepted || calls.length !== 1) throw new Error('signed delivery not forwarded');
  });
  console.log('✓ Unsigned flood does not block signed delivery test passed');
}

async function testVerifiedOverLimitReturns429() {
  await withEnv({ LINQ_WEBHOOK_SECRET: VALID_SECRET }, async (calls) => {
    const ip = { 'x-forwarded-for': '203.0.113.8' };
    for (let i = 0; i < 100; i++) {
      expectStatus(await post({ ...ip, ...standardHeaders(VALID_SECRET, RECEIVED, `msg_lim_${i}`) }, RECEIVED), 200, `delivery ${i}`);
    }
    const res = await post({ ...ip, ...standardHeaders(VALID_SECRET, RECEIVED, 'msg_lim_over') }, RECEIVED);
    expectStatus(res, 429, 'verified delivery over limit');
    if (!res.getHeaders()['Retry-After'] || calls.length !== 100) throw new Error('expected Retry-After and no forward');
  });
  console.log('✓ Verified delivery over limit returns 429 test passed');
}

// Run all tests
async function runTests() {
  try {
    await testHealthCheck();
    await testMethodNotAllowed();
    await testFailClosedNoSecretNoBypass();
    await testInvalidSignature();
    await testBypassIgnoredWhenSecretSet();
    await testNoSecretLeakage();
    await testOversizedBodyContentLength();
    await testOversizedBodyStreaming();
    await testContentLengthMismatch();
    await testProductionIgnoresAllowUnsigned();
    await testLegacyOnlySignatureRejected();
    await testMalformedSecretRejected();
    await testUnsignedFloodDoesNotBlockSignedDelivery();
    await testVerifiedOverLimitReturns429();
    
    console.log('\nAll tests passed! ✓');
    // Force exit to avoid hanging on setInterval in handler
    process.exit(0);
  } catch (error) {
    console.error('\n✗ Test failed:', error.message);
    process.exit(1);
  }
}

runTests();
