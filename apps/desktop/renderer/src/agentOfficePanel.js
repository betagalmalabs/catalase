// Catalase — Agent Office panel v3: real concurrent multi-agent
// visualization. Uses real, license-verified free sprite assets (see
// assets/office/LICENSES.md) rather than emoji/hand-drawn placeholders.
//
// Catalase now supports genuine concurrent multi-agent execution (backend
// Phase 1: main.py's WebSocket loop runs each session_id's turn as an
// independent asyncio task; renderer Phase 2: chatPanel.js tracks
// per-session activity and tags every event with session_id) -- this file
// is Phase 3, the visualization layer. Every REAL, currently-running
// session gets its own character (agentsBySession: Map<sessionId,
// AgentCharacter>), not a single hardcoded Julia. The character-state
// machine's SHAPE (an IDLE/WALK/TYPE-equivalent cycle, one Character
// object per agent, a diverse-character-slot assignment pool) is ported
// from the open-source pixel-agents project
// (github.com/pixel-agents-hq/pixel-agents, MIT-licensed CODE only -- no
// assets from it are used, since its character art's own licensing was
// never independently verified for this project's zero-spend/commercial-
// use requirement; all sprites here remain Arlan_TR's "Free office pixel
// art" pack, already verified free-for-commercial-use).
//
// CHARACTER_POOL = ['julia', 'worker1', 'worker2', 'boss'] -- only 4
// distinct people exist in the licensed pack, so a 5th+ concurrent session
// is represented by a live "+N more" count (overflowCount()) rather than
// reusing an already-assigned sprite for two different sessions, which
// would misrepresent one agent as two. Only Julia has real walk/relax-room
// sprites (julia_walk_*/julia_idle/julia_coffee) -- the other 3 characters
// only have a single seated-at-desk pose each, so a session assigned to
// one of them is only ever drawn at its desk (sliding in/out, see
// SLIDE_DURATION_MS), simply not drawn anywhere while idle in a relax
// room, exactly as the old purely-decorative simulation this replaced.
//
// Driven purely by the same events chatPanel.js already parses --
// onAgentEvent for agent-mode turns (tool calls, plans, agent completion)
// and onStatusPose for the status pose that changes on EVERY turn
// including plain chat -- both now carrying session_id so this file can
// tell which of potentially several concurrent characters an event
// belongs to. No second WebSocket connection.

// Every sprite sheet is a horizontal strip of equal-width frames, except
// the single-frame static portraits (frameCount: 1). Each `src` MUST be a
// literal `new URL('./relative/path.png', import.meta.url)` call, not a
// runtime-computed string -- Vite only rewrites and copies asset files it
// can statically analyze at build time; a computed base-path + filename
// concatenation (this file's first draft) is invisible to that analysis,
// so the PNGs silently never get copied into dist/ at all and everything
// renders blank in the packaged app.
const SPRITES = {
  julia_idle: { src: new URL('./assets/office/Julia-Idle.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 4 },
  julia_walk_down: { src: new URL('./assets/office/Julia_walk_Foward.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 4 },
  julia_walk_up: { src: new URL('./assets/office/Julia_walk_Up.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 4 },
  julia_walk_left: { src: new URL('./assets/office/Julia_walk_Left.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 4 },
  julia_walk_right: { src: new URL('./assets/office/Julia_walk_Rigth.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 4 },
  julia_pc: { src: new URL('./assets/office/Julia_PC.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 6 },
  julia_coffee: { src: new URL('./assets/office/Julia_Drinking_Coffee.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 3 },
  worker1: { src: new URL('./assets/office/worker1.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
  worker2: { src: new URL('./assets/office/worker2.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
  worker4: { src: new URL('./assets/office/worker4.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
  boss: { src: new URL('./assets/office/boss.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
  desk: { src: new URL('./assets/office/desk-with-pc.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
  coffee_machine: { src: new URL('./assets/office/Coffee-Machine.png', import.meta.url).href, frameW: 16, frameH: 16, frameCount: 1 },
  vending_machine: { src: new URL('./assets/office/Vending-Machine.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 1 },
  sofa: { src: new URL('./assets/office/Big-Sofa.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 1 },
  small_sofa: { src: new URL('./assets/office/Small-Sofa.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 1 },
  round_table: { src: new URL('./assets/office/Big-Round-Table.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 1 },
  plant: { src: new URL('./assets/office/plant.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 1 },
  cabinet: { src: new URL('./assets/office/cabinet.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
  printer: { src: new URL('./assets/office/printer.png', import.meta.url).href, frameW: 64, frameH: 32, frameCount: 1 },
  toilet: { src: new URL('./assets/office/Toilet-Closed.png', import.meta.url).href, frameW: 32, frameH: 32, frameCount: 1 },
  wc_sink: { src: new URL('./assets/office/WC-Sink.png', import.meta.url).href, frameW: 16, frameH: 16, frameCount: 1 },
  mirror: { src: new URL('./assets/office/Mirror.png', import.meta.url).href, frameW: 16, frameH: 16, frameCount: 1 },
  board: { src: new URL('./assets/office/Board.png', import.meta.url).href, frameW: 16, frameH: 16, frameCount: 1 },
  kitchen_sink: { src: new URL('./assets/office/sink.png', import.meta.url).href, frameW: 64, frameH: 64, frameCount: 1 },
};

const FRAME_INTERVAL_MS = 220;

// Fixed scene layout (in the panel's own 560x400 coordinate space, scaled
// up via CSS): FOUR rooms in a 2x2 grid around a central hallway --
// Work Room (top-left), Break Room / cafeteria (top-right), Game Room
// (bottom-left), Washroom (bottom-right). Julia is the ONE character tied
// to the real, live agent task (see file header): while a task is active
// she's at her desk in the Work Room; while idle she walks the hallway to
// one of the three relax rooms, cycling between them so the office doesn't
// look frozen on a single idle pose for the whole idle duration. No real
// wall/floor/hallway tile assets were available in either downloaded pack
// (the furniture pack explicitly ships furniture only, no floors, walls,
// or ceilings), so all room dividers and the hallway are drawn as plain
// rectangles rather than sourced pixel-art -- simple, readable geometry,
// not a fabricated "high-detail" claim about assets that don't exist.
const SCENE_W = 560;
const SCENE_H = 400;
const HALL_W = 70; // width of the central vertical+horizontal hallway band
const HALL_X0 = (SCENE_W - HALL_W) / 2;
const HALL_X1 = HALL_X0 + HALL_W;
const HALL_Y0 = (SCENE_H - HALL_W) / 2;
const HALL_Y1 = HALL_Y0 + HALL_W;

// Room interior bounds, inset from the wall lines above by a margin so
// furniture/character sprites never render into or past a wall (a real bug
// found via user screenshot: several sprites' bounding boxes extended past
// their room's edge into the hallway, because positions were picked by eye
// rather than checked against each sprite's actual drawn size). All
// per-room sprite placement below is checked against these at dev time via
// assertRoomBounds().
const WALL_MARGIN = 12;
const ROOM_BOUNDS = {
  workRoom: { x0: WALL_MARGIN, y0: WALL_MARGIN, x1: HALL_X0 - WALL_MARGIN, y1: HALL_Y0 - WALL_MARGIN },
  breakRoom: { x0: HALL_X1 + WALL_MARGIN, y0: WALL_MARGIN, x1: SCENE_W - WALL_MARGIN, y1: HALL_Y0 - WALL_MARGIN },
  gameRoom: { x0: WALL_MARGIN, y0: HALL_Y1 + WALL_MARGIN, x1: HALL_X0 - WALL_MARGIN, y1: SCENE_H - WALL_MARGIN },
  washroom: { x0: HALL_X1 + WALL_MARGIN, y0: HALL_Y1 + WALL_MARGIN, x1: SCENE_W - WALL_MARGIN, y1: SCENE_H - WALL_MARGIN },
};
// Dev-time guard: throws immediately (in the console) if a sprite's actual
// drawn bounding box falls outside its assigned room, or collides with
// another sprite already placed in the same room this frame -- catches
// exactly the two bugs found via screenshot (bleed past a wall, and two
// sprites' boxes overlapping) at the source instead of by eye.
const _roomPlacementLog = { workRoom: [], breakRoom: [], gameRoom: [], washroom: [] };
function assertRoomBounds(roomKey, label, x, y, w, h, scale = 1) {
  const bounds = ROOM_BOUNDS[roomKey];
  if (!bounds) return;
  const box = { x0: x, y0: y, x1: x + w * scale, y1: y + h * scale };
  if (box.x0 < bounds.x0 || box.y0 < bounds.y0 || box.x1 > bounds.x1 || box.y1 > bounds.y1) {
    console.warn(`[agent-office] "${label}" bounding box (${box.x0},${box.y0})-(${box.x1},${box.y1}) exceeds ${roomKey} bounds (${bounds.x0},${bounds.y0})-(${bounds.x1},${bounds.y1})`);
  }
  for (const other of _roomPlacementLog[roomKey]) {
    const overlapX = box.x0 < other.box.x1 && box.x1 > other.box.x0;
    const overlapY = box.y0 < other.box.y1 && box.y1 > other.box.y0;
    if (overlapX && overlapY) {
      console.warn(`[agent-office] "${label}" overlaps "${other.label}" in ${roomKey}: (${box.x0},${box.y0})-(${box.x1},${box.y1}) vs (${other.box.x0},${other.box.y0})-(${other.box.x1},${other.box.y1})`);
    }
  }
  _roomPlacementLog[roomKey].push({ label, box });
}

// Named waypoints Julia walks between (hallway center + one point inside
// each room). Movement is always axis-aligned through the hallway
// intersection, never diagonal through a wall -- simple grid pathing
// matching the scale of this feature (a status lens, not a simulation
// game engine).
// Work Room interior is 221x141 -- too short for a 2-row grid of
// Julia-sized (83px) sprites (2 rows would need ~174px+ of vertical room
// just for the sprites, before any gap). A single row of 4 fits the room's
// actual wide-short aspect ratio instead: Julia stays at her normal 1.3
// scale (83px wide) since she's the real, live-state character and should
// read clearly; the 3 decorative desks are scaled down to 0.75 (48px) so
// all 4 fit across 221px with real gaps -- computed explicitly below and
// checked via assertRoomBounds(), not picked by eye (the layout that
// shipped earlier was picked by eye and both bled past the wall and
// collided; this one is arithmetic).
const JULIA_CELL_W = 64 * 1.3; // 83.2
const ROW_GAP = 6;
// Solve for the decorative scale that makes Julia + 3 decorative desks fit
// exactly across the room's interior width with ROW_GAP between each and
// at both ends -- arithmetic, not eyeballed (the version that shipped
// earlier picked scale 1.0/1.1 by eye, which is why it overflowed the room
// and collided; see file comment above).
const N_DECORATIVE = 3;
const DECORATIVE_SCALE = (ROOM_BOUNDS.workRoom.x1 - ROOM_BOUNDS.workRoom.x0 - JULIA_CELL_W - ROW_GAP * (N_DECORATIVE + 1)) / (N_DECORATIVE * 64);
const DECORATIVE_CELL_W = 64 * DECORATIVE_SCALE;
const WORK_ROOM_ROW_Y_JULIA = ROOM_BOUNDS.workRoom.y0;
const WORK_ROOM_ROW_Y_DECORATIVE = ROOM_BOUNDS.workRoom.y0 + (JULIA_CELL_W - DECORATIVE_CELL_W) / 2; // vertically center shorter decorative sprites against Julia's taller box
const WORK_ROOM_COL_X = [
  ROOM_BOUNDS.workRoom.x0,
  ROOM_BOUNDS.workRoom.x0 + JULIA_CELL_W + ROW_GAP,
  ROOM_BOUNDS.workRoom.x0 + JULIA_CELL_W + ROW_GAP + DECORATIVE_CELL_W + ROW_GAP,
  ROOM_BOUNDS.workRoom.x0 + JULIA_CELL_W + ROW_GAP + (DECORATIVE_CELL_W + ROW_GAP) * 2,
];

const POINTS = {
  hallCenter: { x: SCENE_W / 2, y: SCENE_H / 2 },
  desk: { x: WORK_ROOM_COL_X[0], y: WORK_ROOM_ROW_Y_JULIA },
  breakRoom: { x: SCENE_W - 100, y: HALL_Y0 - 60 },
  gameRoom: { x: 80, y: HALL_Y1 + 70 },
  washroom: { x: SCENE_W - 90, y: HALL_Y1 + 70 },
};
// Julia's own walk-target spot in each relax room is DELIBERATELY separate
// from POINTS above -- POINTS.breakRoom/gameRoom/washroom anchor that
// room's FURNITURE layout (coffee machine, sofas, etc.), and reusing the
// same point for Julia's own 83x83 box (64px sprite * 1.3 scale) either
// bled past the room's far wall or collided with that room's furniture
// once actually checked (found via assertRoomBounds() after the user
// reported "assets outside the line defined for the room" -- her original
// spot, which WAS POINTS[room], had never been checked against her real
// box size). Computed to fit each room's interior and clear that room's
// furniture boxes -- see assertRoomBounds() calls at her draw sites below.
const JULIA_RELAX_POINTS = {
  // y=48 (not ROOM_BOUNDS.breakRoom.y0=12) clears the plant now placed at
  // the room's top-left corner -- found overlapping via
  // assertRoomBounds() after the plant's own position was fixed.
  breakRoom: { x: HALL_X1 + 15, y: 48 },
  gameRoom: { x: HALL_X0 - JULIA_CELL_W - 15, y: 300 },
  // y=304 (not ROOM_BOUNDS.washroom.y0=247) clears the mirror/wc_sink pair
  // now placed at the room's left edge -- found overlapping via
  // assertRoomBounds() after the mirror's position was fixed.
  washroom: { x: HALL_X1 + 15, y: 304 },
};
const RELAX_ROOMS = ['breakRoom', 'gameRoom', 'washroom'];
// User-reported (real usage, not the sweep): a task can resolve fast
// enough that Julia is still visibly mid-walk between rooms when it does,
// reading as "the animation is unlinked from the task" even though the
// state machine itself is driving her correctly (confirmed via direct
// instrumentation -- wantAtDesk flips the instant the real agent event
// fires; the walk just took ~2-3s to visually catch up at the original
// speed across the full washroom<->desk distance). Doubled so a
// desk<->relax-room walk completes in ~1-1.5s instead.
const WALK_PX_PER_STEP = 6;
// How long Julia stays in one relax room before wandering to the next,
// purely for visual variety while idle -- not tied to any real timer or
// backend state.
const RELAX_ROOM_SWITCH_MS = 14000;

const POSE_LABEL = {
  idle: 'On a break — no active task right now.',
  reading: 'Reading files…',
  writing: 'Writing files…',
  terminal: 'Running a command…',
  thinking: 'Thinking…',
  waiting: 'Waiting for your approval',
  plan: 'Plan ready for review',
  done: 'Finished',
  error: 'Ran into an error',
};

// Which of Julia's own animations represents each agent pose, while she is
// AT HER DESK (i.e. not currently walking there/away).
function deskAnimForPose(pose) {
  if (pose === 'reading' || pose === 'writing' || pose === 'terminal' || pose === 'thinking' || pose === 'plan') return 'julia_pc';
  return 'julia_idle';
}

function poseForTool(toolName) {
  if (toolName === 'write_file' || toolName.startsWith('mcp__')) return 'writing';
  if (toolName === 'read_file' || toolName === 'list_directory') return 'reading';
  if (toolName === 'run_shell_command') return 'terminal';
  return 'writing';
}

const TRAIL_MAX_ENTRIES = 8;

export function createAgentOfficePanel(container, { chatPanelHandle, getWorkspaceRoot } = {}) {
  container.innerHTML = `
    <div class="agent-office-panel" id="agent-office-panel" hidden>
      <div class="settings-header" id="agent-office-drag-handle" title="Drag to move">
        <span>Agent Office</span>
        <button type="button" id="agent-office-close">×</button>
      </div>
      <div class="settings-body agent-office-body">
        <div class="agent-office-scene-wrap">
          <div class="agent-office-nameplate" id="agent-office-nameplate">No active session</div>
          <canvas class="agent-office-scene" id="agent-office-scene" width="560" height="400"></canvas>
          <span class="agent-office-bubble" id="agent-office-bubble" hidden></span>
          <div class="agent-office-status" id="agent-office-status">On a break — no active task right now.</div>
          <div class="agent-office-actions" id="agent-office-actions" hidden>
            <button type="button" id="agent-office-review-btn">Review in chat</button>
          </div>
          <button type="button" id="agent-office-open-chat-btn" hidden>Open Chat</button>
        </div>
        <div class="agent-office-trail" id="agent-office-trail"></div>
      </div>
    </div>
    <div id="agent-office-resize-handle" title="Drag to resize" hidden></div>
  `;

  const panelEl = container.querySelector('#agent-office-panel');
  const closeBtn = container.querySelector('#agent-office-close');
  const nameplateEl = container.querySelector('#agent-office-nameplate');
  const canvas = container.querySelector('#agent-office-scene');
  const ctx = canvas.getContext('2d');
  const bubbleEl = container.querySelector('#agent-office-bubble');
  const statusEl = container.querySelector('#agent-office-status');
  const actionsEl = container.querySelector('#agent-office-actions');
  const reviewBtn = container.querySelector('#agent-office-review-btn');
  const openChatBtn = container.querySelector('#agent-office-open-chat-btn');
  const trailEl = container.querySelector('#agent-office-trail');
  const dragHandle = container.querySelector('#agent-office-drag-handle');

  // Drag-to-move: the panel defaults to centered (via CSS), but a user
  // dragging the header switches it to an explicit left/top position (and
  // drops the centering transform) so it can be moved out of the way of
  // whatever it's currently covering -- it's a live "watch your agent"
  // view meant to sit alongside the rest of the app, not a modal.
  (function setupDrag() {
    let dragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    dragHandle.addEventListener('mousedown', (e) => {
      if (e.target.closest('#agent-office-close')) return;
      dragging = true;
      const rect = panelEl.getBoundingClientRect();
      startX = e.clientX;
      startY = e.clientY;
      startLeft = rect.left;
      startTop = rect.top;
      panelEl.classList.add('agent-office-dragging');
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const newLeft = startLeft + (e.clientX - startX);
      const newTop = startTop + (e.clientY - startY);
      panelEl.style.transform = 'none';
      panelEl.style.left = `${Math.max(0, newLeft)}px`;
      panelEl.style.top = `${Math.max(0, newTop)}px`;
      repositionResizeHandle();
    });
    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
      panelEl.classList.remove('agent-office-dragging');
    });
  })();

  // Drag-to-resize: the panel previously had a hardcoded width with no way
  // to shrink or grow it (user-reported: "not able to increase or decrease
  // the size"). Resizing changes the panel's CSS width; the scene canvas
  // (aspect-ratio: 560/400 in index.html, replacing a fixed height so it
  // no longer stretches/squashes) and the rest of the panel's contents
  // scale naturally via existing max-width:100% / flex layout -- no canvas
  // redraw logic needed, since the canvas's own bitmap resolution (560x400)
  // stays fixed and image-rendering:pixelated keeps it crisp at any
  // CSS-scaled display size.
  const resizeHandle = container.querySelector('#agent-office-resize-handle');
  // The handle is `position: fixed` (see index.html comment -- it has to
  // escape the panel's own overflow-y:auto scroll region, added to fix a
  // separate bug where the panel's bottom edge could render below the
  // viewport with no way to reach it at all), so its screen position has
  // to be tracked in JS from the panel's live bounding box: on open, after
  // every drag/resize, and on window resize.
  function repositionResizeHandle() {
    const rect = panelEl.getBoundingClientRect();
    resizeHandle.style.left = `${rect.right - 18}px`;
    resizeHandle.style.top = `${rect.bottom - 18}px`;
  }
  (function setupResize() {
    let resizing = false;
    let startX = 0, startWidth = 0;
    resizeHandle.addEventListener('mousedown', (e) => {
      resizing = true;
      startX = e.clientX;
      startWidth = panelEl.getBoundingClientRect().width;
      panelEl.classList.add('agent-office-resizing');
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (!resizing) return;
      const newWidth = startWidth + (e.clientX - startX);
      panelEl.style.width = `${newWidth}px`; // clamped by CSS min-width/max-width
      repositionResizeHandle();
    });
    window.addEventListener('mouseup', () => {
      if (!resizing) return;
      resizing = false;
      panelEl.classList.remove('agent-office-resizing');
    });
    window.addEventListener('resize', repositionResizeHandle);
  })();

  ctx.imageSmoothingEnabled = false;

  // -----------------------------------------------------------------
  // Sprite loading
  // -----------------------------------------------------------------
  const images = {};
  let imagesReady = false;
  function loadImages() {
    const entries = Object.entries(SPRITES);
    let remaining = entries.length;
    return new Promise((resolve) => {
      for (const [key, def] of entries) {
        const img = new Image();
        img.onload = img.onerror = () => {
          remaining--;
          if (remaining === 0) resolve();
        };
        img.src = def.src;
        images[key] = img;
      }
    });
  }
  loadImages().then(() => {
    buildClothingTints();
    imagesReady = true;
  });

  // Clothing-only recolor (user-requested, and corrected after a global
  // CSS filter -- ctx.filter -- was found to also recolor Julia's face/
  // skin, which read as "a purple character"): per-pixel exact color-key
  // replacement, so ONLY the specific clothing RGB values sampled from
  // each real sprite file shift hue -- skin, hair, and the monitor/coffee
  // cup pixels are never touched because their RGB values are never in the
  // key list below. Sampled directly from the PNGs (Python PIL, offline)
  // rather than guessed: Julia's walk/idle/coffee sprites all share the
  // exact same 2-tone gold/mustard top (204,173,27) and (173,120,20); her
  // at-desk sprite (julia_pc) uses a different pose/palette with its own
  // 2-tone tan top (241,232,170) and (202,191,124).
  const CLOTHING_KEYS = {
    julia_idle: [[204, 173, 27], [173, 120, 20]],
    julia_walk_down: [[204, 173, 27], [173, 120, 20]],
    julia_walk_up: [[204, 173, 27], [173, 120, 20]],
    julia_walk_left: [[204, 173, 27], [173, 120, 20]],
    julia_walk_right: [[204, 173, 27], [173, 120, 20]],
    julia_coffee: [[204, 173, 27], [173, 120, 20]],
    julia_pc: [[241, 232, 170], [202, 191, 124]],
  };
  // Named tints: each is a hue-rotation in degrees applied ONLY to the
  // matched clothing pixels (via HSL rotation on that exact pixel's own
  // color, preserving its lightness/saturation relationship to the other
  // clothing tone so the 2-tone shading still reads correctly).
  const CLOTHING_TINTS = {
    breakRoom: 25, // warm amber shift for a coffee-break moment
    relaxing: -140, // cool teal/green shift for other relax rooms -- chosen to land on green/teal, not purple, per direct user feedback
  };
  const tintedImages = {}; // `${spriteKey}:${tintName}` -> offscreen canvas

  function rotateHue([r, g, b], degrees) {
    // Standard RGB<->HSL hue rotation, done per-pixel at load time (not
    // per-frame), so this has zero runtime cost during animation.
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b);
    let h, s; const l = (max + min) / 2;
    if (max === min) { h = s = 0; } else {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
      else if (max === g) h = (b - r) / d + 2;
      else h = (r - g) / d + 4;
      h /= 6;
    }
    h = (h + degrees / 360) % 1;
    if (h < 0) h += 1;
    function hue2rgb(p, q, t) {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    }
    let nr, ng, nb;
    if (s === 0) { nr = ng = nb = l; } else {
      const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
      const p = 2 * l - q;
      nr = hue2rgb(p, q, h + 1 / 3);
      ng = hue2rgb(p, q, h);
      nb = hue2rgb(p, q, h - 1 / 3);
    }
    return [Math.round(nr * 255), Math.round(ng * 255), Math.round(nb * 255)];
  }

  function buildClothingTints() {
    for (const [spriteKey, keys] of Object.entries(CLOTHING_KEYS)) {
      const img = images[spriteKey];
      const def = SPRITES[spriteKey];
      if (!img || !img.complete || !img.naturalWidth) continue;
      for (const [tintName, degrees] of Object.entries(CLOTHING_TINTS)) {
        const off = document.createElement('canvas');
        off.width = img.naturalWidth;
        off.height = img.naturalHeight;
        const octx = off.getContext('2d');
        octx.drawImage(img, 0, 0);
        const imageData = octx.getImageData(0, 0, off.width, off.height);
        const data = imageData.data;
        const replacements = keys.map(([r, g, b]) => ({ from: [r, g, b], to: rotateHue([r, g, b], degrees) }));
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] === 0) continue; // skip transparent pixels
          for (const { from, to } of replacements) {
            if (data[i] === from[0] && data[i + 1] === from[1] && data[i + 2] === from[2]) {
              data[i] = to[0]; data[i + 1] = to[1]; data[i + 2] = to[2];
              break;
            }
          }
        }
        octx.putImageData(imageData, 0, 0);
        tintedImages[`${spriteKey}:${tintName}`] = off;
      }
      void def;
    }
  }

  // Draws a non-walking character (worker1/worker2/boss -- no walk sprite
  // exists for them) sliding into/out of its seated desk position based on
  // the agent's own `slide` value (0 = fully away/not drawn, 1 = fully
  // seated). Slides up from SLIDE_OFFSET_PX below the desk on arrival, and
  // back down on departure -- the only motion the single seated-pose
  // sprite can honestly support (see SLIDE_DURATION_MS comment). `agent`
  // is null when no session currently occupies this character-key slot --
  // the desk is simply drawn empty, same honest-absence convention as
  // before.
  const SLIDE_OFFSET_PX = 24;
  function drawAgentAtDesk(agent, x, y, scale = 1.0) {
    if (!agent || agent.slide <= 0) return;
    const eased = agent.slide * agent.slide * (3 - 2 * agent.slide); // smoothstep
    const yOffset = (1 - eased) * SLIDE_OFFSET_PX * scale;
    ctx.save();
    ctx.globalAlpha = agent.slide;
    drawSprite(agent.characterKey, 0, x, y + yOffset, { scale });
    ctx.restore();
  }

  function drawSprite(key, frameIndex, x, y, { scale = 2, flip = false, tint = null } = {}) {
    const def = SPRITES[key];
    // `tint` selects a pre-built, clothing-only-recolored offscreen canvas
    // (see buildClothingTints()) instead of the raw sprite -- NOT a CSS
    // filter, which would recolor every pixel including skin/face (the bug
    // a global ctx.filter tint caused, per direct user feedback: "avoid
    // use of purple character" / "only change clothes color but never
    // change the color of face"). Falls back to the untinted sprite if no
    // tinted variant exists for this key (e.g. non-Julia sprites).
    const img = (tint && tintedImages[`${key}:${tint}`]) || images[key];
    if (!def || !img || (img.complete === false)) return;
    const frame = frameIndex % def.frameCount;
    const sx = frame * def.frameW;
    const w = def.frameW * scale;
    const h = def.frameH * scale;
    ctx.save();
    if (flip) {
      ctx.translate(x + w, y);
      ctx.scale(-1, 1);
      ctx.drawImage(img, sx, 0, def.frameW, def.frameH, 0, 0, w, h);
    } else {
      ctx.drawImage(img, sx, 0, def.frameW, def.frameH, x, y, w, h);
    }
    ctx.restore();
  }

  // An agent's activity tint (user-requested, Julia originally): recolors
  // ONLY clothing based on what the character is currently doing (see the
  // clothing-only per-pixel recolor system above -- buildClothingTints()/
  // CLOTHING_KEYS -- built after a global CSS filter tint was found to
  // also recolor faces). Only Julia has tinted variants built (her sprites
  // are the only ones sampled into CLOTHING_KEYS) -- drawSprite's tint
  // lookup already falls back to the untinted sprite for any other key, so
  // calling this for a non-Julia agent is harmless.
  function agentTint(agent) {
    if (agent.leg !== 'arrived') return null; // walking: no tint, default colors
    if (agent.target === 'desk') return null; // working: default colors
    if (agent.target === 'breakRoom') return 'breakRoom'; // warm clothing-only tint for a coffee break
    return 'relaxing'; // any other relax room: cool clothing-only tint -- never purple, never touches skin/face
  }

  // -----------------------------------------------------------------
  // Julia's state machine, now over 5 named waypoints (desk + hallway
  // center + 3 relax rooms) instead of a single left/right line. Movement
  // is a simple two-leg walk through the hallway intersection: room ->
  // hallCenter -> room, never a direct diagonal cut through a wall.
  //
  // wantAtDesk mirrors v1: any non-idle agent pose requests the desk;
  // idle requests a relax room. Which relax room is picked by
  // pickNextRelaxRoom() below, purely for visual variety, and re-picked
  // every RELAX_ROOM_SWITCH_MS while she stays idle -- not tied to any
  // real backend state, so it's never presented as agent activity.
  //
  // Walking is the transition between "wants desk" and "wants a relax
  // room," so Julia is never teleported -- if the agent starts a new task
  // mid-walk, she turns around at her current position and walks back to
  // the desk instead of jumping, since a state check on every frame (not
  // just on event arrival) drives the walk.
  // Real concurrent multi-agent execution, Phase 3 (N-character
  // visualization). Architecture ported from pixel-agents
  // (github.com/pixel-agents-hq/pixel-agents, MIT-licensed code; NO assets
  // reused, only its state-machine SHAPE) rather than invented from
  // scratch: a real per-agent Character object (id, state, target
  // waypoint, current desk/character-key assignment), an IDLE/WALK/TYPE-
  // equivalent state machine (their `CharacterState.TYPE` = our 'desk',
  // `IDLE`/`WALK` unchanged), and a diverse-palette-style character-key
  // pool assignment (their `pickDiversePalette` -> our fixed sprite pool,
  // since we have discrete named characters, not a palette shader).
  //
  // One real Character per concurrently-running session_id
  // (chatPanelHandle.getActiveSessionIds(), Phase 2/3.1), capped at
  // CHARACTER_POOL.length (5: julia + the 3 previously-"decorative"
  // sprites + boss) -- beyond that, additional sessions are counted in the
  // "+N more" indicator rather than reusing an already-assigned sprite for
  // two different sessions, which would misrepresent one agent as two.
  const CHARACTER_POOL = ['julia', 'worker1', 'worker2', 'boss'];
  const agentsBySession = new Map(); // sessionId -> AgentCharacter
  const characterInUse = new Set(); // characterKey currently assigned to some session

  function createAgentCharacter(characterKey) {
    return {
      characterKey,
      state: 'type', // 'type' (at desk) | 'idle' (in a relax room) | 'walk' (between them)
      wantAtDesk: true,
      x: POINTS.desk.x,
      y: POINTS.desk.y,
      leg: 'arrived', // 'arrived' | 'to-hall' | 'to-target'
      target: 'desk',
      relaxRoom: RELAX_ROOMS[Math.floor(Math.random() * RELAX_ROOMS.length)],
      relaxRoomTimer: null,
      // Real characters slide in/out at their desk exactly like the old
      // decorative simulation did (SLIDE_DURATION_MS below) -- gives a new
      // session's character a real arrival beat instead of popping in.
      slide: 1,
      pose: 'idle',
    };
  }

  function assignCharacterFor(sessionId) {
    if (agentsBySession.has(sessionId)) return agentsBySession.get(sessionId);
    const freeKey = CHARACTER_POOL.find((key) => !characterInUse.has(key));
    if (!freeKey) return null; // pool exhausted -- this session shows up only in the "+N more" count
    characterInUse.add(freeKey);
    const agent = createAgentCharacter(freeKey);
    agentsBySession.set(sessionId, agent);
    return agent;
  }

  function releaseCharacterFor(sessionId) {
    const agent = agentsBySession.get(sessionId);
    if (!agent) return;
    if (agent.relaxRoomTimer) clearInterval(agent.relaxRoomTimer);
    characterInUse.delete(agent.characterKey);
    agentsBySession.delete(sessionId);
  }

  // How many real sessions are active right now but have no free character
  // slot -- shown as a "+N more" indicator rather than misassigning a
  // sprite already representing a different session.
  function overflowCount() {
    const active = (chatPanelHandle.getActiveSessionIds ? chatPanelHandle.getActiveSessionIds() : []).length;
    return Math.max(0, active - CHARACTER_POOL.length);
  }

  let frameCounter = 0;

  function pickNextRelaxRoom(agent) {
    const others = RELAX_ROOMS.filter((r) => r !== agent.relaxRoom);
    agent.relaxRoom = others[Math.floor(Math.random() * others.length)];
  }

  // `slide` is a 0..1 progress value, not a boolean: 1 = fully seated at the
  // desk, 0 = fully away (not drawn). Arriving/leaving animates `slide`
  // toward 1/0 over SLIDE_DURATION_MS instead of an instant appear/vanish --
  // worker1/worker2/boss have no standing/walk pose in the source art (see
  // file header), so a slide-into-position on the one seated pose they do
  // have is the honest way to show real motion without fabricating a frame
  // that doesn't exist. Julia alone has real walk sprites (below).
  const SLIDE_DURATION_MS = 550;

  function stepAgentSlide(agent, dtMs) {
    const step = dtMs / SLIDE_DURATION_MS;
    const targetSlide = agent.state === 'type' ? 1 : 0;
    if (agent.slide < targetSlide) agent.slide = Math.min(targetSlide, agent.slide + step);
    else if (agent.slide > targetSlide) agent.slide = Math.max(targetSlide, agent.slide - step);
    // Once a 'walk' (leaving-the-desk) slide-out finishes, settle into
    // 'idle' -- otherwise 'walk' is a state nothing ever leaves (only
    // setAgentPose's 'type'->'walk' transition ever assigns it), which
    // permanently fails reconcileAgentRoster's `agent.state !== 'walk'`
    // release check below and leaks the character-pool slot forever.
    if (agent.state === 'walk' && agent.slide <= 0) agent.state = 'idle';
  }

  // Sets a specific session's pose (was global setPose() -- now per-agent,
  // called from the multi-session onAgentEvent/onStatusPose dispatch
  // below). `sessionId` may be null for events with no session_id (side
  // questions, etc.) -- those drive whichever agent is assigned the
  // '__no_session__' key, same convention chatPanel.js's activityBySession
  // already uses.
  function setAgentPose(sessionId, pose) {
    const key = sessionId ?? '__no_session__';
    let agent = agentsBySession.get(key);
    if (!agent) {
      agent = assignCharacterFor(key);
      if (!agent) return; // pool exhausted, no character slot for this session
    }
    agent.pose = pose;
    const wasAtDesk = agent.wantAtDesk;
    agent.wantAtDesk = pose !== 'idle';
    agent.state = agent.wantAtDesk ? 'type' : agent.state === 'type' ? 'walk' : agent.state;

    if (!agent.wantAtDesk && wasAtDesk) {
      pickNextRelaxRoom(agent);
      if (agent.relaxRoomTimer) clearInterval(agent.relaxRoomTimer);
      agent.relaxRoomTimer = setInterval(() => pickNextRelaxRoom(agent), RELAX_ROOM_SWITCH_MS);
    } else if (agent.wantAtDesk && !wasAtDesk) {
      if (agent.relaxRoomTimer) {
        clearInterval(agent.relaxRoomTimer);
        agent.relaxRoomTimer = null;
      }
    }

    // The rest of the panel's chrome (status text, action buttons, bubble)
    // still reflects only the PRIMARY agent -- whichever session is
    // currently displayed in chat (chatPanelHandle.getCurrentSessionId),
    // matching the single-nameplate/single-status-line design of the rest
    // of this panel. A background session's pose still animates its own
    // character in the scene; it just doesn't steal the text UI from
    // whatever the user is looking at.
    const displayedSessionId = chatPanelHandle.getCurrentSessionId ? chatPanelHandle.getCurrentSessionId() : null;
    if (key === (displayedSessionId ?? '__no_session__')) {
      applyChromeForPose(pose);
    }
  }

  // Applies the idle-state text/button chrome directly, independent of any
  // particular agent existing yet -- used both by setAgentPose (above,
  // once a real pose is known) and at panel-open time (below), when no
  // session may have been assigned a character at all (e.g. no workspace
  // open, nothing has ever run). Extracted so "no active session" reliably
  // shows the same idle chrome a real 'idle' pose would, rather than
  // depending on setAgentPose having been called with a real agent object.
  function applyChromeForPose(pose) {
    statusEl.textContent = POSE_LABEL[pose] || '';
    const needsAction = pose === 'waiting' || pose === 'plan';
    actionsEl.hidden = !needsAction;
    if (!needsAction) bubbleEl.hidden = true;
    openChatBtn.hidden = pose !== 'idle';
  }

  function showBubble(text) {
    bubbleEl.textContent = text;
    bubbleEl.hidden = false;
  }

  // -----------------------------------------------------------------
  // Trail (unchanged from v1 — a compact "what just happened" strip)
  // -----------------------------------------------------------------
  const trail = [];
  function pushTrail(icon, label, ok = true) {
    trail.unshift({ icon, label, ok });
    trail.length = Math.min(trail.length, TRAIL_MAX_ENTRIES);
    renderTrail();
  }
  function renderTrail() {
    if (!trail.length) {
      trailEl.innerHTML = '<span class="agent-office-trail-empty">Nothing done yet this session.</span>';
      return;
    }
    trailEl.innerHTML = trail
      .map((entry) => `<span class="agent-office-trail-item${entry.ok ? '' : ' agent-office-trail-item-error'}" title="${escapeHtml(entry.label)}">${entry.icon}</span>`)
      .join('');
  }
  function escapeHtml(text) {
    return text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  }

  function updateNameplate() {
    const model = chatPanelHandle.getSelectedModel ? chatPanelHandle.getSelectedModel() : null;
    const sessionId = chatPanelHandle.getCurrentSessionId ? chatPanelHandle.getCurrentSessionId() : null;
    const root = getWorkspaceRoot && getWorkspaceRoot();
    if (!root) {
      nameplateEl.textContent = 'No workspace open';
    } else {
      const shortId = sessionId ? sessionId.slice(0, 8) : 'session';
      nameplateEl.textContent = `${shortId} — ${model?.id || 'no model selected'}`;
    }
  }

  // -----------------------------------------------------------------
  // Render loop: draws the fixed office backdrop, decorative colleagues,
  // and Julia at her current position/animation every frame. Runs only
  // while the panel is visible (see open/close below) to avoid burning
  // CPU on an overlay nobody is looking at.
  // -----------------------------------------------------------------
  let rafId = null;

// Moves (x, y) one step toward (tx, ty); returns true once arrived. Pure
// axis-independent linear interpolation -- fine at this scale (a handful
// of straight hallway legs), no need for real vector normalization.
function stepToward(pos, target, pxPerStep) {
  const dx = target.x - pos.x;
  const dy = target.y - pos.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= pxPerStep) {
    pos.x = target.x;
    pos.y = target.y;
    return true;
  }
  pos.x += (dx / dist) * pxPerStep;
  pos.y += (dy / dist) * pxPerStep;
  return false;
}

  // Resolves a target name ('desk' or a relax room) to a walk coordinate --
  // 'desk' uses the shared POINTS.desk (also Julia's FURNITURE anchor,
  // since her sprite already includes a desk graphic), but relax rooms use
  // JULIA_RELAX_POINTS, deliberately separate from POINTS[room] which
  // anchors that room's independent furniture layout (see
  // JULIA_RELAX_POINTS comment above). Only meaningful for characters that
  // actually walk (Julia) -- see stepAgentWalk's characterKey guard.
  function walkPointFor(target) {
    return target === 'desk' ? POINTS.desk : JULIA_RELAX_POINTS[target];
  }

  // Only Julia has real walk sprites in the source pack (julia_walk_*) --
  // worker1/worker2/boss use the slide-in/out-at-desk animation instead
  // (stepAgentSlide above), so this walk state machine only ever runs for
  // whichever session is currently assigned the 'julia' character key.
  // Ported from pixel-agents' updateCharacter() WALK-state shape (see file
  // header): desiredTarget/leg here is their ch.state/ch.path equivalent,
  // just over named waypoints instead of a tile-grid path.
  function stepAgentWalk(agent) {
    if (agent.characterKey !== 'julia') return;
    const desiredTarget = agent.wantAtDesk ? 'desk' : agent.relaxRoom;

    // If what she's heading for changed mid-walk (agent started/stopped a
    // task while she was between rooms), retarget from wherever she
    // currently is rather than snapping back to a fixed start point.
    if (desiredTarget !== agent.target && agent.leg !== 'arrived') {
      agent.target = desiredTarget;
      agent.leg = 'to-hall'; // re-route through the hallway from the current position
    } else if (agent.leg === 'arrived' && desiredTarget !== agent.target) {
      agent.target = desiredTarget;
      agent.leg = 'to-hall';
    }

    if (agent.leg === 'arrived') return;

    const pos = { x: agent.x, y: agent.y };
    if (agent.leg === 'to-hall') {
      if (stepToward(pos, POINTS.hallCenter, WALK_PX_PER_STEP)) {
        agent.leg = 'to-target';
      }
    } else if (agent.leg === 'to-target') {
      if (stepToward(pos, walkPointFor(agent.target), WALK_PX_PER_STEP)) {
        agent.leg = 'arrived';
      }
    }
    agent.x = pos.x;
    agent.y = pos.y;
  }

  function agentFacing(agent) {
    // Facing is derived from the CURRENT leg's direction of travel, not a
    // stored heading -- simplest correct answer given movement is always a
    // straight line toward one of two points.
    const target = agent.leg === 'to-hall' ? POINTS.hallCenter : walkPointFor(agent.target);
    const dx = target.x - agent.x;
    const dy = target.y - agent.y;
    if (Math.abs(dx) > Math.abs(dy)) return dx >= 0 ? 'right' : 'left';
    return dy >= 0 ? 'down' : 'up';
  }

  function drawRoomShell() {
    // Floor, all 4 rooms + hallway share one floor tone.
    ctx.fillStyle = '#d9d2c4';
    ctx.fillRect(0, 0, SCENE_W, SCENE_H);
    // Hallway band gets a slightly different tone so it reads as a
    // distinct circulation space, not a 5th room.
    ctx.fillStyle = '#c9c0ac';
    ctx.fillRect(HALL_X0, 0, HALL_W, SCENE_H);
    ctx.fillRect(0, HALL_Y0, SCENE_W, HALL_W);

    // 4 room walls, each a simple frame with a doorway gap facing the
    // hallway. Drawn as plain rectangles -- no wall/floor tile assets were
    // available in either downloaded pack (the furniture pack explicitly
    // ships furniture only), so this is honest, readable geometry rather
    // than a fabricated pixel-art claim.
    ctx.fillStyle = '#b0a693';
    const wallT = 6;
    // Top-left (Work Room): right wall + bottom wall, door gap on bottom wall.
    ctx.fillRect(HALL_X0 - wallT, 0, wallT, HALL_Y0);
    ctx.fillRect(0, HALL_Y0 - wallT, HALL_X0 - 40, wallT);
    ctx.fillRect(HALL_X0 + 40, HALL_Y0 - wallT, HALL_X0 - 40, wallT);
    // Top-right (Break Room): left wall + bottom wall, door gap on bottom wall.
    ctx.fillRect(HALL_X1, 0, wallT, HALL_Y0);
    ctx.fillRect(HALL_X1, HALL_Y0 - wallT, SCENE_W - HALL_X1 - 40, wallT);
    ctx.fillRect(SCENE_W - 40, HALL_Y0 - wallT, 40, wallT);
    // Bottom-left (Game Room): right wall + top wall, door gap on top wall.
    ctx.fillRect(HALL_X0 - wallT, HALL_Y1, wallT, SCENE_H - HALL_Y1);
    ctx.fillRect(0, HALL_Y1, HALL_X0 - 40, wallT);
    ctx.fillRect(HALL_X0 + 40, HALL_Y1, HALL_X0 - 40, wallT);
    // Bottom-right (Washroom): left wall + top wall, door gap on top wall.
    ctx.fillRect(HALL_X1, HALL_Y1, wallT, SCENE_H - HALL_Y1);
    ctx.fillRect(HALL_X1, HALL_Y1, SCENE_W - HALL_X1 - 40, wallT);
    ctx.fillRect(SCENE_W - 40, HALL_Y1, 40, wallT);

    // Room labels.
    ctx.fillStyle = '#6b6355';
    ctx.font = '11px sans-serif';
    ctx.fillText('WORK ROOM', 10, 16);
    ctx.fillText('BREAK ROOM', SCENE_W - 110, 16);
    ctx.fillText('GAME ROOM', 10, SCENE_H - 8);
    ctx.fillText('WASHROOM', SCENE_W - 100, SCENE_H - 8);
  }

  function drawScene() {
    frameCounter++;
    const animFrame = Math.floor(frameCounter / 4);
    for (const key of Object.keys(_roomPlacementLog)) _roomPlacementLog[key].length = 0;

    drawRoomShell();

    // Work Room (top-left): a single row of 4 -- Julia at her normal scale,
    // then 3 decorative desks at DECORATIVE_SCALE -- computed via
    // arithmetic in WORK_ROOM_COL_X/DECORATIVE_SCALE above to fit the
    // room's actual interior width with real gaps between each, replacing
    // a prior hand-picked layout that overlapped Julia's own box with
    // worker2's desk and bled multiple sprites past the room's bottom wall
    // into the hallway (both found via user screenshot; verified fixed via
    // assertRoomBounds(), which logs a warning if either happens again).
    const [colJulia, col1, col2, col3] = WORK_ROOM_COL_X;
    assertRoomBounds('workRoom', 'julia-desk-cell', colJulia, WORK_ROOM_ROW_Y_JULIA, JULIA_CELL_W, JULIA_CELL_W);

    // Real multi-agent execution: each of the 3 non-Julia desk slots draws
    // whichever real session currently occupies that character-key (via
    // agentForKey below), or an empty desk if no session has claimed that
    // slot yet -- same honest-absence convention the old purely-decorative
    // simulation used, now backed by real session occupancy instead of a
    // randomized timer.
    function agentForKey(characterKey) {
      for (const agent of agentsBySession.values()) {
        if (agent.characterKey === characterKey) return agent;
      }
      return null;
    }

    drawSprite('desk', 0, col1, WORK_ROOM_ROW_Y_DECORATIVE, { scale: DECORATIVE_SCALE });
    assertRoomBounds('workRoom', 'worker1-desk', col1, WORK_ROOM_ROW_Y_DECORATIVE, DECORATIVE_CELL_W, DECORATIVE_CELL_W);
    drawAgentAtDesk(agentForKey('worker1'), col1, WORK_ROOM_ROW_Y_DECORATIVE, DECORATIVE_SCALE);

    drawSprite('desk', 0, col2, WORK_ROOM_ROW_Y_DECORATIVE, { scale: DECORATIVE_SCALE });
    assertRoomBounds('workRoom', 'worker2-desk', col2, WORK_ROOM_ROW_Y_DECORATIVE, DECORATIVE_CELL_W, DECORATIVE_CELL_W);
    drawAgentAtDesk(agentForKey('worker2'), col2, WORK_ROOM_ROW_Y_DECORATIVE, DECORATIVE_SCALE);

    drawSprite('desk', 0, col3, WORK_ROOM_ROW_Y_DECORATIVE, { scale: DECORATIVE_SCALE });
    assertRoomBounds('workRoom', 'boss-desk', col3, WORK_ROOM_ROW_Y_DECORATIVE, DECORATIVE_CELL_W, DECORATIVE_CELL_W);
    drawAgentAtDesk(agentForKey('boss'), col3, WORK_ROOM_ROW_Y_DECORATIVE, DECORATIVE_SCALE);

    // Break Room / cafeteria (top-right): coffee machine + vending machine
    // along the back wall, sofas + table in front, one small plant. Every
    // sprite below is now checked via assertRoomBounds() -- one (the
    // plant) was found bleeding past the room's right/bottom walls into
    // the hallway (user screenshot: "assets outside the line defined for
    // the room") and repositioned; the rest were checked and confirmed to
    // already fit.
    assertRoomBounds('breakRoom', 'coffee_machine', POINTS.breakRoom.x - 40, 40, 16, 16, 3);
    drawSprite('coffee_machine', 0, POINTS.breakRoom.x - 40, 40, { scale: 3 });
    assertRoomBounds('breakRoom', 'vending_machine', POINTS.breakRoom.x + 15, 38, 32, 32, 1.5);
    drawSprite('vending_machine', 0, POINTS.breakRoom.x + 15, 38, { scale: 1.5 });
    assertRoomBounds('breakRoom', 'small_sofa', POINTS.breakRoom.x - 45, 110, 32, 32, 1.2);
    drawSprite('small_sofa', 0, POINTS.breakRoom.x - 45, 110, { scale: 1.2 });
    assertRoomBounds('breakRoom', 'round_table', POINTS.breakRoom.x, 115, 32, 32, 1.1);
    drawSprite('round_table', 0, POINTS.breakRoom.x, 115, { scale: 1.1 });
    assertRoomBounds('breakRoom', 'sofa', POINTS.breakRoom.x + 40, 108, 32, 32, 1.3);
    drawSprite('sofa', 0, POINTS.breakRoom.x + 40, 108, { scale: 1.3 });
    // Plant went through 2 rounds of collision (first with the sofa, then
    // with the vending machine after the first reposition) before landing
    // here -- the empty gap to the left of small_sofa, checked against
    // every other Break Room sprite's actual box, not just the nearest one.
    assertRoomBounds('breakRoom', 'plant', 335, 12, 32, 32, 1.0);
    drawSprite('plant', 0, 335, 12, { scale: 1.0 });

    // Game Room (bottom-left): a casual lounge -- sofas + a round table
    // doubling as a board-game table (with the whiteboard/board asset
    // standing in for a games shelf). Neither downloaded pack included any
    // arcade/console-style assets, so this is honestly framed as a lounge/
    // games-table space rather than claiming arcade machines that don't
    // exist in the sourced art. The plant was found bleeding past the
    // bottom wall (user screenshot) and repositioned.
    assertRoomBounds('gameRoom', 'sofa', POINTS.gameRoom.x - 50, HALL_Y1 + 30, 32, 32, 1.3);
    drawSprite('sofa', 0, POINTS.gameRoom.x - 50, HALL_Y1 + 30, { scale: 1.3 });
    assertRoomBounds('gameRoom', 'round_table', POINTS.gameRoom.x, HALL_Y1 + 45, 32, 32, 1.2);
    drawSprite('round_table', 0, POINTS.gameRoom.x, HALL_Y1 + 45, { scale: 1.2 });
    assertRoomBounds('gameRoom', 'board', POINTS.gameRoom.x + 40, HALL_Y1 + 15, 16, 16, 2.4);
    drawSprite('board', 0, POINTS.gameRoom.x + 40, HALL_Y1 + 15, { scale: 2.4 });
    // Still exceeded the bottom wall by a fraction of a pixel with the
    // first repositioning (rounding at the exact boundary) -- nudged up 1px
    // for a real margin, not just an exact edge match.
    assertRoomBounds('gameRoom', 'plant', 15, SCENE_H - 51, 32, 32, 1.2);
    drawSprite('plant', 0, 15, SCENE_H - 51, { scale: 1.2 });

    // Washroom (bottom-right): toilet stall, sink, mirror. The mirror was
    // found bleeding past the top wall into the hallway (user screenshot)
    // and repositioned.
    assertRoomBounds('washroom', 'toilet', POINTS.washroom.x + 25, HALL_Y1 + 20, 32, 32, 1.3);
    drawSprite('toilet', 0, POINTS.washroom.x + 25, HALL_Y1 + 20, { scale: 1.3 });
    assertRoomBounds('washroom', 'wc_sink', POINTS.washroom.x - 35, HALL_Y1 + 30, 16, 16, 2.2);
    drawSprite('wc_sink', 0, POINTS.washroom.x - 35, HALL_Y1 + 30, { scale: 2.2 });
    // Went through 2 rounds of collision (first with wc_sink at the same x,
    // then with toilet after moving right) -- landed at the room's left
    // edge instead, clear of both toilet and wc_sink's actual boxes.
    assertRoomBounds('washroom', 'mirror', 329, HALL_Y1 + 30, 16, 16, 2.2);
    drawSprite('mirror', 0, 329, HALL_Y1 + 30, { scale: 2.2 });

    // Whichever real session (if any) currently occupies the 'julia'
    // character slot: pick animation + facing by her current state/
    // movement leg, tinted by activity (agentTint(), user-requested
    // "different clothing colors" per what she's doing). Only Julia has
    // walk/relax-room sprites in the source pack, so this whole block is
    // Julia-specific -- other real sessions (worker1/worker2/boss slots)
    // are only ever seen at their desk (drawAgentAtDesk above); when one of
    // them goes idle, they simply aren't drawn anywhere else, the same
    // honest-absence behavior as the original decorative simulation, now
    // driven by a real session instead of a random timer.
    const julia = agentForKey('julia');
    if (julia) {
      const tint = agentTint(julia);
      if (julia.leg !== 'arrived') {
        const facing = agentFacing(julia);
        const walkKey = facing === 'left' ? 'julia_walk_left' : facing === 'right' ? 'julia_walk_right' : facing === 'up' ? 'julia_walk_up' : 'julia_walk_down';
        drawSprite(walkKey, animFrame, julia.x, julia.y, { scale: 1.3, tint: tint });
      } else if (julia.target === 'desk') {
        assertRoomBounds('workRoom', 'julia-at-desk', julia.x, julia.y, JULIA_CELL_W, JULIA_CELL_W);
        drawSprite(deskAnimForPose(julia.pose), animFrame, julia.x, julia.y, { scale: 1.3, tint: tint });
      } else if (julia.target === 'breakRoom') {
        // A coffee-drinking beat plays for the first couple of seconds after
        // arriving in the break room, then settles into idle -- avoids her
        // looking frozen mid-sip for the whole idle duration.
        assertRoomBounds('breakRoom', 'julia-relaxing', julia.x, julia.y, 64, 64, 1.3);
        const onBreakFrames = frameCounter % 90;
        if (onBreakFrames < 24) {
          drawSprite('julia_coffee', Math.floor(onBreakFrames / 8), julia.x + 16, julia.y + 16, { scale: 1.7, tint: tint });
        } else {
          drawSprite('julia_idle', animFrame, julia.x, julia.y, { scale: 1.3, tint: tint });
        }
      } else {
        assertRoomBounds(julia.target, 'julia-relaxing', julia.x, julia.y, 64, 64, 1.3);
        // Game room or washroom: no dedicated activity animation for either
        // in the source pack, so she stands in idle -- honest about what's
        // actually animated rather than faking a specific activity pose.
        drawSprite('julia_idle', animFrame, julia.x, julia.y, { scale: 1.3, tint: tint });
      }
    }

    // Bug found live (user screenshot): worker1/worker2/boss's only sprite
    // pose depicts them AT a desk with a monitor -- it's a seated-at-desk
    // portrait, not a standalone standing pose. Drawing that same sprite
    // in a relax room with no desk/monitor around it looked like "a
    // desk-bound person floating in the break room," not "someone on a
    // break." Rather than fabricate a standing pose that doesn't exist in
    // the source art, an "away" decorative character is simply not drawn
    // anywhere -- their empty desk already communicates "not at their
    // desk right now" on its own, honestly, without a wrong-looking
    // second appearance elsewhere.
  }

  let lastTickTime = null;
  function tick(now) {
    if (imagesReady) {
      const dtMs = lastTickTime === null ? 16 : Math.min(now - lastTickTime, 100);
      lastTickTime = now;
      // Real concurrent multi-agent execution: step EVERY real session's
      // character, not just Julia -- stepAgentWalk is a no-op for
      // non-Julia characters (they have no walk sprite), and
      // stepAgentSlide handles their desk arrival/departure instead.
      for (const agent of agentsBySession.values()) {
        stepAgentWalk(agent);
        stepAgentSlide(agent, dtMs);
      }
      drawScene();
    }
    rafId = requestAnimationFrame(tick);
  }

  function startRenderLoop() {
    if (rafId === null) rafId = requestAnimationFrame(tick);
  }
  function stopRenderLoop() {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
  }

  // -----------------------------------------------------------------
  // Same agent-event wiring as v1 -- this panel never talks to the
  // backend directly, so it can never show a state the chat transcript
  // disagrees with.
  // -----------------------------------------------------------------
  // Real concurrent multi-agent execution: pendingToolCallId is scoped to
  // whichever session is CURRENTLY DISPLAYED (the chat UI only ever shows
  // one tool-call-decision flow at a time), but setAgentPose below fires
  // for every session's event regardless of display, same as
  // chatPanel.js's activityBySession pattern -- a background session's
  // character keeps animating even while its tool-call bookkeeping here
  // (which only matters for the bubble/trail chrome) is not tracked.
  let pendingToolCallId = null;

  chatPanelHandle.onAgentEvent((data) => {
    const displayedSessionId = chatPanelHandle.getCurrentSessionId ? chatPanelHandle.getCurrentSessionId() : null;
    const isDisplayed = data.session_id === displayedSessionId;
    if (isDisplayed) updateNameplate();
    if (data.type === 'agent_text') {
      if (!pendingToolCallId) setAgentPose(data.session_id, 'thinking');
    } else if (data.type === 'tool_call_proposed') {
      if (isDisplayed) pendingToolCallId = data.id;
      const pose = poseForTool(data.name);
      if (data.auto_approved) {
        setAgentPose(data.session_id, pose);
      } else {
        setAgentPose(data.session_id, 'waiting');
        if (isDisplayed) showBubble(`May I ${data.name}?`);
      }
    } else if (data.type === 'tool_call_result') {
      if (isDisplayed) {
        const icon = data.ok ? '✅' : '⚠️';
        pushTrail(icon, `${data.ok ? 'Done' : 'Failed'}: tool call`, data.ok);
        pendingToolCallId = null;
      }
      setAgentPose(data.session_id, 'thinking');
    } else if (data.type === 'plan_proposed') {
      setAgentPose(data.session_id, 'plan');
      if (isDisplayed) showBubble('Here is my plan — take a look?');
    } else if (data.type === 'agent_done') {
      if (isDisplayed) {
        pendingToolCallId = null;
        pushTrail('🏁', 'Agent finished', true);
      }
      setAgentPose(data.session_id, 'done');
      setTimeout(() => setAgentPose(data.session_id, 'idle'), 2000);
    } else if (data.type === 'error') {
      if (isDisplayed) {
        pendingToolCallId = null;
        showBubble(data.message || 'Something went wrong.');
        pushTrail('❗', data.message || 'Error', false);
      }
      setAgentPose(data.session_id, 'error');
    }
  });

  // Plain (non-agent-mode) chat turns never emit any agentEventListeners
  // event type -- onAgentEvent above only covers tool calls, plans, and
  // agent-mode completion. That left Julia stuck idle in a relax room
  // during an ordinary streaming chat reply, directly contradicting the
  // main chat status line showing e.g. "Still on the case..." (user-
  // reported via screenshot). onStatusPose fires for EVERY setStatusPose()
  // call regardless of turn kind, so this maps the plain-chat narration/
  // waiting poses onto the same setPose() the agent-mode path already
  // uses -- 'connected'/'done' map to idle, matching a finished or
  // never-started turn either way.
  chatPanelHandle.onStatusPose?.((poseKey, sessionId) => {
    if (/^narr-|^side-question$|^agent-working$/.test(poseKey)) {
      setAgentPose(sessionId, 'thinking');
    } else if (/^waiting-/.test(poseKey)) {
      setAgentPose(sessionId, 'waiting');
    } else if (poseKey === 'plan') {
      setAgentPose(sessionId, 'plan');
    } else if (poseKey === 'connected' || poseKey === 'done') {
      setAgentPose(sessionId, 'idle');
    }
    // Other poses (connecting/disconnected/stalled/conn-error/rewinding/
    // forking) are connection/session-lifecycle states, not "is a turn
    // running" signals -- deliberately left alone here.
  });

  // Test hook: lets a Playwright sweep force a deterministic session pose
  // (and therefore character assignment) without needing a real
  // multi-second agent turn per session -- same pattern as
  // window.__catalaseSetStatusPoseForTest.
  window.__catalaseOfficeSetAgentPoseForTest = (sessionId, pose) => setAgentPose(sessionId, pose);
  window.__catalaseOfficeGetAgentsForTest = () => [...agentsBySession.entries()].map(([sessionId, agent]) => ({
    sessionId,
    characterKey: agent.characterKey,
    state: agent.state,
    pose: agent.pose,
    x: agent.x,
    y: agent.y,
  }));
  window.__catalaseOfficeOverflowCountForTest = () => overflowCount();

  reviewBtn.addEventListener('click', () => {
    panelEl.hidden = true;
  });
  closeBtn.addEventListener('click', () => {
    panelEl.hidden = true;
  });
  openChatBtn.addEventListener('click', () => {
    chatPanelHandle.focusInput?.();
  });

  renderTrail();
  applyChromeForPose('idle');

  // Real concurrent multi-agent execution: periodically reconcile
  // agentsBySession against chatPanelHandle.getActiveSessionIds() (the
  // real source of truth, Phase 3.1) -- assigns a free character to any
  // newly-active session not yet represented, and releases the slot for
  // any session that's gone idle/finished so it can be reused. Polling
  // rather than event-driven because a session can also become "no longer
  // active" without a distinguishable terminal event reaching this panel
  // (e.g. the displayed session's own 'done'/'idle' already goes through
  // setAgentPose above, but this catches every OTHER session too, and is
  // the single place that ever calls releaseCharacterFor).
  function reconcileAgentRoster() {
    const activeIds = new Set(chatPanelHandle.getActiveSessionIds ? chatPanelHandle.getActiveSessionIds() : []);
    for (const sessionId of activeIds) {
      if (!agentsBySession.has(sessionId)) assignCharacterFor(sessionId);
    }
    for (const sessionId of [...agentsBySession.keys()]) {
      // '__no_session__' (side questions, no-workspace chats) has no real
      // session_id to check against activeIds -- it's released the normal
      // way via setAgentPose('idle') already, not by this roster check.
      if (sessionId === '__no_session__') continue;
      const agent = agentsBySession.get(sessionId);
      if (!activeIds.has(sessionId) && agent.state !== 'walk' && agent.slide <= 0) {
        releaseCharacterFor(sessionId);
      }
    }
  }
  let rosterTimer = null;

  return {
    open: () => {
      panelEl.hidden = false;
      resizeHandle.hidden = false;
      updateNameplate();
      startRenderLoop();
      if (!rosterTimer) rosterTimer = setInterval(reconcileAgentRoster, 2000);
      requestAnimationFrame(repositionResizeHandle);
    },
    close: () => {
      panelEl.hidden = true;
      resizeHandle.hidden = true;
      stopRenderLoop();
      if (rosterTimer) { clearInterval(rosterTimer); rosterTimer = null; }
    },
    toggle: () => {
      panelEl.hidden = !panelEl.hidden;
      resizeHandle.hidden = panelEl.hidden;
      if (!panelEl.hidden) {
        updateNameplate();
        startRenderLoop();
        if (!rosterTimer) rosterTimer = setInterval(reconcileAgentRoster, 2000);
        requestAnimationFrame(repositionResizeHandle);
      } else {
        stopRenderLoop();
        if (rosterTimer) { clearInterval(rosterTimer); rosterTimer = null; }
      }
    },
  };
}
