type Position = { x: number; y: number };
type Monitor = { workArea: { position: Position; size: { width: number; height: number } } };

// A large display's edge can be closer to an adjacent small display's center.
// Select by actual overlap before using distance for off-screen windows.
export function getNearestMonitor<T extends Monitor>(
  position: Position, width: number, height: number, monitors: T[],
): T | null {
  const centerX = position.x + width / 2;
  const centerY = position.y + height / 2;
  let best: T | null = null;
  let bestArea = -1;
  let bestDistance = Infinity;
  for (const monitor of monitors) {
    const { position: origin, size } = monitor.workArea;
    const right = origin.x + size.width;
    const bottom = origin.y + size.height;
    const area = Math.max(0, Math.min(position.x + width, right) - Math.max(position.x, origin.x))
      * Math.max(0, Math.min(position.y + height, bottom) - Math.max(position.y, origin.y));
    const dx = Math.max(origin.x - centerX, 0, centerX - right);
    const dy = Math.max(origin.y - centerY, 0, centerY - bottom);
    const distance = dx * dx + dy * dy;
    if (area > bestArea || (area === bestArea && distance < bestDistance)) {
      best = monitor;
      bestArea = area;
      bestDistance = distance;
    }
  }
  return best;
}
