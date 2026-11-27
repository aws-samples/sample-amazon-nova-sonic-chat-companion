/** Stable volume samples: re-rendering never regenerates a flickering cloud. */
export function createOrbParticles(count = 6000): Float32Array {
  const particles = new Float32Array(count * 4);
  let state = 17431;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const y = random() * 2 - 1;
    const angle = random() * Math.PI * 2;
    const ring = Math.sqrt(1 - y * y);
    const radius = 0.25 + 0.75 * Math.cbrt(random());
    particles.set(
      [
        Math.cos(angle) * ring * radius,
        y * radius,
        Math.sin(angle) * ring * radius,
        random(),
      ],
      i * 4,
    );
  }
  return particles;
}
