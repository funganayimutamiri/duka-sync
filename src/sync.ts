import type { Device } from './device.ts';
import { Link, LinkDropped } from './link.ts';
import type { Op, VersionVector } from './types.ts';

type SyncMessage =
  | { t: 'hello'; from: string; vv: VersionVector }
  | { t: 'ops'; from: string; vv: VersionVector; ops: Op[] };

/**
 * Plain JSON on the wire. Counting its bytes is the point for now; a compact
 * encoding is a later step and is not the hard problem in this package.
 */
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const encode = (msg: SyncMessage): Uint8Array => encoder.encode(JSON.stringify(msg));
const decode = (bytes: Uint8Array): SyncMessage => JSON.parse(decoder.decode(bytes)) as SyncMessage;

export interface SyncResult {
  completed: boolean;
  /** Bytes put on the wire in both directions, including any partial message cut by a drop. */
  bytes: number;
  /** Bytes of a message that was cut mid-flight and therefore delivered nothing. */
  wastedBytes: number;
  messages: number;
  opsToInitiator: number;
  opsToResponder: number;
}

/**
 * Three-message anti-entropy exchange:
 *   1. initiator -> responder: hello + version vector
 *   2. responder -> initiator: ops the initiator lacks + responder's vector
 *   3. initiator -> responder: ops the responder lacks
 * Each side applies a batch atomically on receipt, so a drop between messages
 * leaves both replicas valid, just less up to date.
 */
export function sync(initiator: Device, responder: Device, link: Link = new Link()): SyncResult {
  const result: SyncResult = {
    completed: false,
    bytes: 0,
    wastedBytes: 0,
    messages: 0,
    opsToInitiator: 0,
    opsToResponder: 0,
  };

  const send = (msg: SyncMessage): SyncMessage => {
    const encoded = encode(msg);
    result.messages++;
    try {
      const delivered = decode(link.transmit(encoded));
      result.bytes += encoded.length;
      return delivered;
    } catch (err) {
      if (err instanceof LinkDropped) {
        result.bytes += err.bytesSent;
        result.wastedBytes += err.bytesSent;
      }
      throw err;
    }
  };

  try {
    const hello = send({ t: 'hello', from: initiator.id, vv: initiator.versionVector() });
    const reply = send({
      t: 'ops',
      from: responder.id,
      vv: responder.versionVector(),
      ops: responder.opsSince(hello.vv),
    });
    if (reply.t !== 'ops') throw new Error('protocol error: expected ops');
    result.opsToInitiator = initiator.applyRemote(reply.ops);

    const push = send({
      t: 'ops',
      from: initiator.id,
      vv: initiator.versionVector(),
      ops: initiator.opsSince(reply.vv),
    });
    if (push.t !== 'ops') throw new Error('protocol error: expected ops');
    result.opsToResponder = responder.applyRemote(push.ops);

    result.completed = true;
    return result;
  } catch (err) {
    if (err instanceof LinkDropped) return result;
    throw err;
  }
}
