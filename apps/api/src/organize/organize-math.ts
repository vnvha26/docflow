export interface Point { id: string; vector: readonly number[] }
export interface Ranked { id: string; score: number }
export type Decision = 'AUTO' | 'REVIEW' | 'NONE';

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let index = 0; index < a.length; index++) {
    dot += a[index] * b[index];
    left += a[index] * a[index];
    right += b[index] * b[index];
  }
  return left && right ? dot / Math.sqrt(left * right) : 0;
}

export function centroid(vectors: readonly (readonly number[])[]): number[] | null {
  if (!vectors.length) return null;
  const sum = new Array<number>(vectors[0].length).fill(0);
  for (const vector of vectors) for (let index = 0; index < sum.length; index++) sum[index] += vector[index] ?? 0;
  return sum.map((value) => value / vectors.length);
}

export function rankFolders(vector: readonly number[], folders: readonly Point[], min: number, limit: number): Ranked[] {
  return folders
    .map((folder) => ({ id: folder.id, score: cosine(vector, folder.vector) }))
    .filter((folder) => folder.score >= min)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function clusterNew(items: readonly Point[], min: number, minSize = 2): { groups: string[][]; waiting: string[] } {
  const neighbours = items.map((item) =>
    items.flatMap((other, index) => (other.id !== item.id && cosine(item.vector, other.vector) >= min ? [index] : [])));
  const core = neighbours.map((list) => list.length + 1 >= minSize);
  const label = new Array<number>(items.length).fill(-1);
  const groups: string[][] = [];
  for (let start = 0; start < items.length; start++) {
    if (!core[start] || label[start] !== -1) continue;
    const group = groups.length;
    groups.push([]);
    const queue = [start];
    label[start] = group;
    while (queue.length) {
      const current = queue.shift()!;
      groups[group].push(items[current].id);
      if (!core[current]) continue;
      for (const next of neighbours[current]) {
        if (label[next] !== -1) continue;
        label[next] = group;
        queue.push(next);
      }
    }
  }
  return { groups, waiting: items.filter((_, index) => label[index] === -1).map((item) => item.id) };
}

export function decide(input: { score: number; top1: string; pick: string | null; sure: boolean; autoMin: number }): Decision {
  if (!input.pick) return 'NONE';
  return input.pick === input.top1 && input.sure && input.score >= input.autoMin ? 'AUTO' : 'REVIEW';
}
