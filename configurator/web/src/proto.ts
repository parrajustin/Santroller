// The firmware's own .proto files, parsed at runtime so the tool's schema is always the repo's.
// (.options files are nanopb-only: sizes and callbacks, no wire changes.)
import protobuf from 'protobufjs';
import enums from '../../../proto/enums.proto?raw';
import inputEnums from '../../../proto/input_enums.proto?raw';
import input from '../../../proto/input.proto?raw';
import device from '../../../proto/device.proto?raw';
import config from '../../../proto/config.proto?raw';
import events from '../../../proto/events.proto?raw';
import commands from '../../../proto/commands.proto?raw';

// Dependencies first; every file shares the one root, so imports resolve without fetching.
const SOURCES = [enums, inputEnums, input, device, config, events, commands];

function buildRoot(): protobuf.Root {
  const root = new protobuf.Root();
  for (const source of SOURCES) {
    // keepCase: field names exactly as in the .proto (deviceName, configChunkSize, ...)
    protobuf.parse(source, root, { keepCase: true, alternateCommentMode: true });
  }
  root.resolveAll();
  return root;
}

export const root = buildRoot();
export const Config = root.lookupType('proto.Config');
export const AuxConfigBlock = root.lookupType('proto.AuxConfigBlock');
export const ConfigInfo = root.lookupType('proto.ConfigInfo');
export const Command = root.lookupType('proto.Command');
export const GetActiveProfiles = root.lookupType('proto.GetActiveProfiles');
export const ReportId = root.lookupEnum('proto.ReportId').values as Record<string, number>;
export const SubType = root.lookupEnum('proto.SubType');

/** Field numbers used for lossless edits of an encoded Config (see wire.ts / names.ts). */
export function fieldId(type: protobuf.Type, name: string): number {
  const field = type.fields[name];
  if (!field) throw new Error(`${type.fullName} has no field ${name}`);
  return field.id;
}
