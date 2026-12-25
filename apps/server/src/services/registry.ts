import type { ServiceDescriptor, ServiceId } from '@arl/shared';

/**
 * The three services the deployment runs. Each descriptor is the only place
 * where a service's name and colour are defined -- the shell, the tabs, the
 * topic root and the MQTT subscriptions are all derived from this list.
 */
export const SERVICES: ServiceDescriptor[] = [
  {
    id: 'rta',
    name: 'Radio Telescope Array',
    shortName: 'RTA',
    description: '100-dish array: dish health, subarray scans and image reconstruction.',
    topicRoot: 'arl/rta',
    accent: '#38bdf8',
  },
  {
    id: 'lwm',
    name: 'Local Weather Monitoring',
    shortName: 'LWM',
    description: 'Five automatic weather stations around the array, plus lightning detection.',
    topicRoot: 'arl/lwm',
    accent: '#34d399',
  },
  {
    id: 'opg',
    name: 'On-demand Power Generation',
    shortName: 'OPG',
    description: 'Solar, battery and diesel hybrid plant supplying the site.',
    topicRoot: 'arl/opg',
    accent: '#fbbf24',
  },
];

const BY_ID = new Map<string, ServiceDescriptor>(SERVICES.map((service) => [service.id, service]));

export function serviceDescriptor(id: string): ServiceDescriptor | undefined {
  return BY_ID.get(id);
}

export function isImplementedService(id: string): id is ServiceId {
  return BY_ID.has(id);
}
