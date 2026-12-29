// Live input events. After the tool selects a profile (SetProfileCommand), the firmware sends an
// EventList, length delimited, in ReportIdConfig input reports (HIDConfigDevice::send_events). Button and
// axis events carry the mapping's index in that profile (config.cpp: mapping_id = profile->mappings.size()).
import { root } from './proto';

const EventList = root.lookupType('proto.EventList');

export interface LiveEvent {
  button?: { id: number; stateRaw: boolean; state: boolean };
  axis?: { id: number; stateRaw: number; state: number };
  led?: { id: number; stateRaw: number; state: number };
  [key: string]: unknown;
}

/** Decodes the events in one ReportIdConfig input report (without its report id byte). */
export function decodeEvents(data: Uint8Array): LiveEvent[] {
  try {
    const list = EventList.toObject(EventList.decodeDelimited(data), { defaults: true, arrays: true }) as { event: LiveEvent[] };
    return list.event;
  } catch {
    return [];
  }
}
