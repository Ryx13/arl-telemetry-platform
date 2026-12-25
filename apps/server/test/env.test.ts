import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env';

/**
 * The environment, not the code, decides where the platform connects.
 *
 * These cases exist because `z.coerce.boolean()` — `Boolean(value)` — reads the
 * string `"false"` as true: a `.env` with `MQTT_TLS=false` switched TLS on and
 * the platform spent its life failing the handshake.
 */
const base = {
  MQTT_BROKER_ADDRESS: '127.0.0.1',
  MQTT_BROKER_PORT: '1883',
  ARL_API_ADDRESS: '127.0.0.1',
};

describe('broker configuration', () => {
  it('keeps the plain scheme when TLS is written as "false"', () => {
    const config = loadConfig({ ...base, MQTT_TLS: 'false' });
    expect(config.mqtt.tls).toBe(false);
    expect(config.mqtt.url).toBe('mqtt://127.0.0.1:1883');
  });

  it('keeps the plain scheme when TLS is absent', () => {
    const config = loadConfig({ ...base });
    expect(config.mqtt.url).toBe('mqtt://127.0.0.1:1883');
  });

  it('enables TLS for the words an operator actually writes', () => {
    for (const value of ['true', 'TRUE', 'yes', 'on', '1']) {
      const config = loadConfig({ ...base, MQTT_TLS: value });
      expect(config.mqtt.tls, value).toBe(true);
      expect(config.mqtt.url).toBe('mqtts://127.0.0.1:1883');
    }
  });

  it('treats an empty flag as off', () => {
    expect(loadConfig({ ...base, MQTT_TLS: '' }).mqtt.tls).toBe(false);
  });

  it('refuses a flag it cannot read rather than guessing', () => {
    expect(() => loadConfig({ ...base, MQTT_TLS: 'sometimes' })).toThrow(/Invalid environment configuration/);
  });

  it('accepts a full broker URL and honours its port', () => {
    const config = loadConfig({ ...base, MQTT_BROKER_ADDRESS: 'mqtt://broker.example:8883' });
    expect(config.mqtt.host).toBe('broker.example');
    expect(config.mqtt.port).toBe(8883);
  });
});
