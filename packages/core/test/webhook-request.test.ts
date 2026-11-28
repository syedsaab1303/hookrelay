import { describe, expect, it } from '@jest/globals';
import {
  buildWebhookHeaders,
  serializeWebhookBody,
  webhookMessageId,
  WEBHOOK_USER_AGENT,
  type Signer,
} from '../src/webhook-request';
import type { SignInput } from '../src/signing';

const EVENT_ID = '0b6f2d0e-5d43-4c1e-9a55-3f1f6c2b7a10';
const DELIVERY_ID = '6a1c4a64-8a0b-4d5e-b5b3-5b9f0c4f2e11';

/** A fake signer: these tests are about headers and bytes, not about the HMAC itself. */
function recordingSigner(): { signer: Signer; calls: SignInput[] } {
  const calls: SignInput[] = [];
  return {
    calls,
    signer: (input) => {
      calls.push(input);
      return 'v1,fake';
    },
  };
}

describe('webhook request', () => {
  it('derives webhook-id from the event, so it is stable across attempts', () => {
    expect(webhookMessageId(EVENT_ID)).toBe(`msg_${EVENT_ID}`);
  });

  it('serialises the body as {type, timestamp, data} with the event time', () => {
    const body = serializeWebhookBody({
      type: 'order.created',
      createdAt: new Date('2026-11-28T10:00:00.123Z'),
      payload: { order_id: 'ord_1', amount: 499 },
    });
    expect(body).toBe(
      '{"type":"order.created","timestamp":"2026-11-28T10:00:00.123Z","data":{"order_id":"ord_1","amount":499}}',
    );
  });

  it('builds all headers and signs exactly the body that will be sent', () => {
    const { signer, calls } = recordingSigner();
    const body = '{"type":"x","timestamp":"t","data":{}}';
    const headers = buildWebhookHeaders(
      {
        eventId: EVENT_ID,
        deliveryId: DELIVERY_ID,
        attemptNo: 3,
        body,
        secrets: ['whsec_a', 'whsec_b'],
        nowSeconds: 1795000000,
      },
      signer,
    );

    expect(headers).toEqual({
      'content-type': 'application/json',
      'user-agent': WEBHOOK_USER_AGENT,
      'webhook-id': `msg_${EVENT_ID}`,
      'webhook-timestamp': '1795000000',
      'webhook-signature': 'v1,fake',
      'x-hookrelay-delivery-id': DELIVERY_ID,
      'x-hookrelay-attempt': '3',
    });
    expect(calls).toEqual([
      {
        msgId: `msg_${EVENT_ID}`,
        timestamp: 1795000000,
        body,
        secrets: ['whsec_a', 'whsec_b'],
      },
    ]);
  });

  it('uses the attempt time for webhook-timestamp, so each retry carries a fresh one', () => {
    const { signer } = recordingSigner();
    const input = {
      eventId: EVENT_ID,
      deliveryId: DELIVERY_ID,
      body: '{}',
      secrets: ['whsec_a'],
    };
    const first = buildWebhookHeaders({ ...input, attemptNo: 1, nowSeconds: 100 }, signer);
    const second = buildWebhookHeaders({ ...input, attemptNo: 2, nowSeconds: 160 }, signer);
    expect(first['webhook-id']).toBe(second['webhook-id']);
    expect(first['webhook-timestamp']).toBe('100');
    expect(second['webhook-timestamp']).toBe('160');
  });
});
