// The Compatibility page's data: for each kind of controller, where it can be used and how.
//
// Supported / Unsupported comes from the firmware (how it picks a USB identity per console in
// src/config/instance_factory.cpp and src/emulation/*, the Wii extension IDs, the PS2 / joybus outputs and the
// Bluetooth modes). Whether a combination has actually been played on is the `status`: everything starts as
// 'untested'. Edit a status to 'works' or 'issues' (with a note) as combinations get tested.

export type CompatStatus = 'works' | 'issues' | 'untested' | 'unsupported';

export const STATUS_LABELS: Record<CompatStatus, string> = {
  works: 'Works',
  issues: 'Issues',
  untested: 'Not tested yet',
  unsupported: 'Unsupported',
};

export interface CompatEntry {
  console: string;
  /** Games, when it's worth saying */
  games?: string;
  /** How it connects there */
  how: string;
  status: CompatStatus;
  /** What else it needs, or what's wrong */
  note?: string;
}

export interface CompatGroup {
  title: string;
  note?: string;
  entries: CompatEntry[];
}

const XBOX_ONE_AUTH = 'Needs an Xbox One / Series controller on the USB host port, an Xbox wireless adapter, an auth chip or a second Pico to answer the console\'s security check';
const PS4_AUTH = 'Turn on PS4/PS5 mode in the profile, and plug a PS4 controller into the USB host port (or use a second Pico) to answer the console\'s security check; without one it stays in PS3 mode';
const PS5_AUTH = 'Same as PS4, with a PS5 controller on the USB host port instead';
const PC = (extra = ''): CompatEntry => ({ console: 'PC', games: 'Clone Hero, YARG, RPCS3, emulators', how: `USB${extra}, or Bluetooth`, status: 'untested' });

export const COMPATIBILITY: CompatGroup[] = [
  {
    title: 'Guitar Hero / Rock Band guitars',
    entries: [
      PC(),
      { console: 'Xbox 360', games: 'Guitar Hero, Rock Band', how: 'USB (security check built in, no dongle)', status: 'untested' },
      { console: 'Xbox One / Series', games: 'Rock Band 4, Fortnite Festival', how: 'USB', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'PS3', games: 'Guitar Hero, Rock Band', how: 'USB', status: 'untested' },
      { console: 'PS4 / PS5', games: 'Rock Band 4, Fortnite Festival', how: 'USB', status: 'untested', note: `${PS4_AUTH}. PS5: ${PS5_AUTH}` },
      { console: 'Wii', games: 'Guitar Hero (GH guitar)', how: 'Wii Remote extension port (wired), or Bluetooth as a Wii Remote', status: 'untested' },
      { console: 'Wii / Wii U', games: 'Rock Band (RB guitar)', how: 'USB, as a Rock Band 2 Wii guitar', status: 'untested' },
      { console: 'Switch / Switch 2', how: 'USB, as a Pro Controller', status: 'untested' },
      { console: 'Original Xbox', how: 'USB (Xbox adapter cable)', status: 'untested' },
      { console: 'PS2', games: 'Guitar Hero (GH guitar)', how: 'PS2 controller port (wired)', status: 'untested', note: 'Rock Band guitars have no PS2 output' },
    ],
  },
  {
    title: 'Drums',
    entries: [
      PC(),
      { console: 'Xbox 360', how: 'USB', status: 'untested' },
      { console: 'Xbox One / Series', games: 'Rock Band 4', how: 'USB', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'PS3', how: 'USB', status: 'untested' },
      { console: 'PS4 / PS5', games: 'Rock Band 4', how: 'USB', status: 'untested', note: PS4_AUTH },
      { console: 'Wii', games: 'Guitar Hero (GH drums)', how: 'Wii Remote extension port, or Bluetooth as a Wii Remote', status: 'untested' },
      { console: 'Wii / Wii U', games: 'Rock Band (RB drums)', how: 'USB, as a Rock Band 2 Wii drum kit', status: 'untested' },
      { console: 'Switch / Switch 2', how: 'USB, as a Pro Controller', status: 'untested' },
      { console: 'Original Xbox', how: 'USB', status: 'untested' },
      { console: 'PS2', how: 'No drum output on the PS2 port', status: 'unsupported' },
    ],
  },
  {
    title: 'Guitar Hero Live guitar',
    entries: [
      PC(),
      { console: 'Xbox 360', how: 'USB', status: 'untested' },
      { console: 'Xbox One / Series', how: 'USB, as a GHL guitar', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'PS3 / Wii U', how: 'USB, as the PS3 / Wii U GHL dongle', status: 'untested' },
      { console: 'PS4', how: 'USB, as a standard pad (not the PS4 GHL dongle)', status: 'untested', note: 'Whether Guitar Hero Live on PS4 accepts it is unknown' },
      { console: 'Switch / Switch 2', how: 'USB, as a Pro Controller', status: 'untested' },
    ],
  },
  {
    title: 'DJ Hero turntable',
    entries: [
      PC(),
      { console: 'Xbox 360', how: 'USB', status: 'untested' },
      { console: 'PS3', how: 'USB', status: 'untested' },
      { console: 'Wii', how: 'Wii Remote extension port, or Bluetooth as a Wii Remote', status: 'untested' },
      { console: 'Xbox One / Series', how: 'USB, as a gamepad', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'PS2', how: 'No turntable output on the PS2 port', status: 'unsupported' },
    ],
  },
  {
    title: 'Gamepads',
    entries: [
      { console: 'PC', how: 'USB (HID or XInput), or Bluetooth', status: 'untested' },
      { console: 'Xbox 360', how: 'USB', status: 'untested' },
      { console: 'Xbox One / Series', how: 'USB', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'PS3', how: 'USB, as a DualShock 3', status: 'untested' },
      { console: 'PS4 / PS5', how: 'USB', status: 'untested', note: PS4_AUTH },
      { console: 'Switch / Switch 2', how: 'USB as a Pro Controller, or the GameCube port', status: 'untested' },
      { console: 'Wii / Wii U', how: 'Wii Remote extension port or Bluetooth, as a Classic Controller', status: 'untested' },
      { console: 'Original Xbox', how: 'USB, as a Duke controller', status: 'untested' },
      { console: 'PS2', how: 'PS2 controller port, as a DualShock', status: 'untested' },
      { console: 'GameCube / N64', how: 'Controller port (joybus)', status: 'untested' },
      { console: 'SNES / NES', how: 'Controller port', status: 'untested' },
    ],
  },
  {
    title: 'Taiko drums',
    entries: [
      PC(),
      { console: 'Switch / Switch 2', games: 'Taiko no Tatsujin', how: 'USB, as a Tatacon', status: 'untested' },
      { console: 'PS4', games: 'Taiko no Tatsujin', how: 'USB, as the Hori taiko drum', status: 'untested', note: PS4_AUTH },
      { console: 'Wii', games: 'Taiko no Tatsujin', how: 'Wii Remote extension port, or Bluetooth as a Wii Remote', status: 'untested' },
      { console: 'PS2', games: 'Taiko no Tatsujin', how: 'PS2 controller port', status: 'untested' },
      { console: 'Xbox 360 / PS3', how: 'USB, as a gamepad', status: 'untested' },
    ],
  },
  {
    title: 'Wheels',
    entries: [
      PC(),
      { console: 'PS3', how: 'USB, as a Logitech G27', status: 'untested' },
      { console: 'PS4 / PS5', how: 'USB, as a Logitech G29', status: 'untested', note: PS4_AUTH },
      { console: 'Xbox 360', how: 'USB', status: 'untested' },
      { console: 'Xbox One / Series', how: 'USB', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'Original Xbox', how: 'USB', status: 'untested' },
      { console: 'GameCube', how: 'Controller port, as a Speed Force wheel', status: 'untested' },
    ],
  },
  {
    title: 'Toy portals (Skylanders, Disney Infinity, LEGO Dimensions)',
    entries: [
      { console: 'PS3 / Wii / Wii U', how: 'USB', status: 'untested' },
      { console: 'Xbox 360', how: 'USB', status: 'untested' },
      { console: 'Xbox One / Series', how: 'USB', status: 'untested', note: XBOX_ONE_AUTH },
      { console: 'PS4', how: 'USB', status: 'untested' },
      { console: 'PC', games: 'RPCS3, Dolphin', how: 'USB (PS3 mode)', status: 'untested' },
      { console: 'Switch / Switch 2', how: 'No portal on Switch', status: 'unsupported' },
    ],
  },
  {
    title: 'Microphones',
    entries: [
      { console: 'PC', how: 'USB audio', status: 'untested' },
      { console: 'PS3 / PS4 / PS5 / Switch / Wii', how: 'USB audio', status: 'untested' },
      { console: 'Xbox 360 / Xbox One', how: 'USB, only when the microphone is the only USB device', status: 'untested' },
      { console: 'Original Xbox', how: 'No microphone output', status: 'unsupported' },
      { console: 'Bluetooth', how: 'No microphone over Bluetooth', status: 'unsupported' },
    ],
  },
  {
    title: 'Drawing tablets (uDraw, Drawsome)',
    entries: [
      { console: 'PC', how: 'USB, as a pen tablet', status: 'untested' },
      { console: 'PS3', how: 'USB, as a uDraw', status: 'untested' },
      { console: 'Xbox 360', how: 'USB, as a uDraw', status: 'untested' },
      { console: 'Wii', how: 'Wii Remote extension port or Bluetooth, as a uDraw or Drawsome', status: 'untested' },
      { console: 'Other consoles', how: 'Shows up as a PC tablet, which consoles don\'t use', status: 'unsupported' },
    ],
  },
  {
    title: 'Other rhythm controllers (pop\'n, beatmania, GuitarFreaks, DrumMania, Project Diva, dance pads)',
    note: 'These show up as a gamepad on most consoles: they work where the game accepts a standard pad.',
    entries: [
      { console: 'PC', games: 'spice2x, emulators', how: 'USB, or Bluetooth', status: 'untested' },
      { console: 'PS2', games: "pop'n music, beatmania, GuitarFreaks, DrumMania", how: 'PS2 controller port', status: 'untested' },
      { console: 'PS4', games: 'Project Diva (Hori controller), dance games', how: 'USB', status: 'untested', note: PS4_AUTH },
      { console: 'Switch / Switch 2', games: 'Project Diva (Hori controller)', how: 'USB', status: 'untested' },
      { console: 'Xbox 360', how: 'USB (dance pad and arcade stick types)', status: 'untested' },
    ],
  },
  {
    title: 'Keyboard and mouse, MIDI',
    entries: [
      { console: 'PC', how: 'USB keyboard / mouse or USB-MIDI; keyboard also over Bluetooth', status: 'untested' },
      { console: 'Consoles', how: 'Shows up as a PC keyboard or MIDI device; only games that take those use it', status: 'untested' },
      { console: 'MIDI over Bluetooth', how: 'No Bluetooth MIDI output', status: 'unsupported' },
    ],
  },
];
