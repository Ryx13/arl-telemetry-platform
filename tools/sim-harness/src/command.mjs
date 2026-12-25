/**
 * Publish an ARL control command and print the broker acknowledgement.
 *
 * Useful for manual testing when `mosquitto_pub` is not installed:
 *
 *   node tools/sim-harness/src/command.mjs \
 *     --service rta --entity main --control set_target \
 *     --value '"tgt-cen"' --researcher arl-b7m
 *
 * --value is parsed as JSON when possible, otherwise passed through as a
 * string, so `--value true`, `--value 42` and `--value '"tgt-cen"'` all work.
 */
import { randomUUID } from 'node:crypto';
import mqtt from 'mqtt';

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const service = argOf('service', 'rta');
const entity = argOf('entity', 'main');
const control = argOf('control', 'start_scan');
const researcher = argOf('researcher', 'arl-b7m');
const rawValue = argOf('value', 'true');
const broker = argOf('broker', `mqtt://${process.env.MQTT_BROKER_ADDRESS ?? 'localhost'}:${process.env.MQTT_BROKER_PORT ?? 1883}`);
const timeoutMs = Number(argOf('timeout', '20000'));

let value = rawValue;
try {
  value = JSON.parse(rawValue);
} catch {
  /* keep as string */
}

const commandId = argOf('id', randomUUID());
const topic = `arl/${service}/cmd/${entity}/${control}`;
const ackTopic = `arl/${service}/ack/${commandId}`;

const client = mqtt.connect(broker, { clientId: `arl-cmd-${process.pid}` });

const finish = (code) => {
  client.end(true, () => process.exit(code));
};

client.on('connect', () => {
  client.subscribe(ackTopic, { qos: 1 }, () => {
    const payload = JSON.stringify({ command_id: commandId, researcher, value });
    client.publish(topic, payload, { qos: 1 }, (error) => {
      if (error) {
        console.error(`[cmd] publish failed: ${error.message}`);
        finish(1);
        return;
      }
      console.log(`[cmd] ${topic} <- ${payload}`);
    });
  });
});

client.on('message', (topicName, payload) => {
  const text = payload.toString('utf8');
  console.log(`[ack] ${topicName} ${text}`);
  let ack;
  try {
    ack = JSON.parse(text);
  } catch {
    finish(0);
    return;
  }
  // Long running controls report in_progress first; wait for a terminal state.
  if (['accepted', 'in_progress'].includes(ack.state)) return;
  console.log(`[ack] terminal state: ${ack.state}${ack.reason ? ` (${ack.reason})` : ''}`);
  finish(ack.state === 'completed' ? 0 : 2);
});

setTimeout(() => {
  console.error(`[cmd] no terminal ack after ${timeoutMs} ms`);
  finish(3);
}, timeoutMs);
