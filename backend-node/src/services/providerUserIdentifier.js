'use strict';

const { createHash } = require('node:crypto');

function hashUserId(userId) {
  // Valid account IDs are positive. Use zero for an ownerless system call.
  return createHash('sha256').update(String(userId ?? 0)).digest('hex');
}

function setArkImageSafetyIdentifier(url, body, userId) {
  let endpoint;
  try { endpoint = new URL(url); } catch (_) { return; }
  if (endpoint.protocol !== 'https:' || endpoint.port) return;

  if (!/^ark\.[a-z0-9-]+\.volces\.com$/.test(endpoint.hostname)
    || endpoint.pathname.replace(/\/$/, '') !== '/api/v3/images/generations') return;

  const model = String(body.model).replace(/[._]/g, '-');
  if (/^(?:doubao-)?seedream-(?:5-5|5-0-(?:pro|flash))(?:-\d{6})?$/i.test(model)) {
    body.safety_identifier = hashUserId(userId);
  }
}

module.exports = { hashUserId, setArkImageSafetyIdentifier };
