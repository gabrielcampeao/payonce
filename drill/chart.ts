export interface Row {
  fault: string;
  repeated: number[];
}

const left = 330;
const column = 190;
const step = 58;
const top = 84;

export function drawChart(workers: string[], rows: Row[], count: number): string {
  const width = left + column * workers.length;
  const height = top + step * rows.length + 8;
  const perLine = Math.ceil(count / 2);
  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" font-family="Segoe UI, Helvetica, Arial, sans-serif" font-size="14" fill="#17211f">`,
    `<title>Refunds paid twice in each failure, out of ${count}</title>`,
    `<rect width="${width}" height="${height}" fill="#fff"/>`,
    `<rect x="16" y="15" width="11" height="11" rx="2" fill="#b3261e"/><text x="34" y="25">paid twice</text>`,
    `<rect x="124" y="15" width="11" height="11" rx="2" fill="#a9cfc3"/><text x="142" y="25">paid once</text>`,
  ];
  workers.forEach((name, index) => {
    parts.push(`<text x="${left + index * column}" y="62" font-weight="600">${name}</text>`);
  });
  rows.forEach((row, line) => {
    const y = top + line * step;
    parts.push(`<path d="M16 ${y - 8}H${width - 16}" stroke="#d9e0dd"/>`);
    parts.push(`<text x="16" y="${y + 20}">${row.fault}</text>`);
    row.repeated.forEach((repeated, index) => {
      for (let square = 0; square < count; square++) {
        const x = left + index * column + (square % perLine) * 14;
        const offset = y + 3 + Math.floor(square / perLine) * 14;
        const fill = square < repeated ? "#b3261e" : "#a9cfc3";
        parts.push(`<rect x="${x}" y="${offset}" width="11" height="11" rx="2" fill="${fill}"/>`);
      }
    });
  });
  return `${parts.join("\n")}\n</svg>\n`;
}
