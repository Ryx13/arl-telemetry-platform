/**
 * Topic structure shared by every ARL service:
 *
 *   arl/<service>/$topology                     retained schema document
 *   arl/<service>/<entity>/telemetry/<stream>   periodic measurements
 *   arl/<service>/<entity>/state/<item>         retained state item
 *   arl/<service>/events/<kind>                 one-off events (alert, scan, ...)
 *   arl/<service>/cmd/<entity>/<control>        commands we publish
 *   arl/<service>/ack/<command_id>              acknowledgements
 */

export type TopicCategory = 'topology' | 'telemetry' | 'state' | 'events' | 'cmd' | 'ack';

export interface ParsedTopic {
  service: string;
  category: TopicCategory;
  /** Entity id for telemetry/state/cmd; entity for events; command id for ack. */
  entity: string | null;
  /** Stream name, state item, event kind or control name. */
  name: string | null;
  raw: string;
}

export const TOPIC_ROOT = 'arl';

export function parseTopic(topic: string): ParsedTopic | null {
  const parts = topic.split('/');
  if (parts.length < 3 || parts[0] !== TOPIC_ROOT) return null;
  const service = parts[1];
  if (!service || service.length > 16) return null;

  if (parts[2] === '$topology' && parts.length === 3) {
    return { service, category: 'topology', entity: null, name: null, raw: topic };
  }
  if (parts.length === 5) {
    const [, , entity, category, name] = parts;
    if (!entity || !category || !name) return null;
    if (category === 'telemetry' || category === 'state' || category === 'cmd') {
      return { service, category, entity, name, raw: topic };
    }
  }
  if (parts.length === 4 && parts[2] === 'events') {
    const kind = parts[3];
    if (!kind) return null;
    return { service, category: 'events', entity: null, name: kind, raw: topic };
  }
  if (parts.length === 4 && parts[2] === 'ack') {
    return { service, category: 'ack', entity: null, name: parts[3] ?? null, raw: topic };
  }
  return null;
}

/**
 * Matches a `$topology` topic pattern (which may contain `+` wildcards) against
 * a concrete topic. Used for entity-kind and field lookup.
 */
export function matchTopicPattern(pattern: string, topic: string): boolean {
  const patternParts = pattern.split('/');
  const topicParts = topic.split('/');
  if (patternParts.length !== topicParts.length) return false;
  for (let i = 0; i < patternParts.length; i += 1) {
    const expected = patternParts[i];
    if (expected === '+') continue;
    if (expected !== topicParts[i]) return false;
  }
  return true;
}

export function telemetryTopic(service: string, entity: string, stream: string): string {
  return `${TOPIC_ROOT}/${service}/${entity}/telemetry/${stream}`;
}

export function stateTopic(service: string, entity: string, item: string): string {
  return `${TOPIC_ROOT}/${service}/${entity}/state/${item}`;
}

export function commandTopic(service: string, entity: string, control: string): string {
  return `${TOPIC_ROOT}/${service}/${entity}/cmd/${control}`;
}

export function ackTopic(service: string, commandId: string): string {
  return `${TOPIC_ROOT}/${service}/ack/${commandId}`;
}

export function topologyTopic(service: string): string {
  return `${TOPIC_ROOT}/${service}/$topology`;
}

/** Subscription filter for everything the platform needs to ingest. */
export function subscriptionFilter(): string {
  return `${TOPIC_ROOT}/+/#`;
}
