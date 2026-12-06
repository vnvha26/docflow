export interface Point { id: string; vector: readonly number[] }
export interface FolderSignal {
  id: string;
  vector: readonly number[] | null;
  nameVector?: readonly number[] | null;
  memberVectors?: readonly (readonly number[])[];
}
export interface Ranked { id: string; score: number }
export type Decision = 'AUTO' | 'REVIEW' | 'NONE';

const TOP_NEIGHBOURS = 3;

export function normalize(vector: readonly number[]): number[] {
  let sum = 0;
  for (let index = 0; index < vector.length; index++) sum += vector[index] * vector[index];
  const norm = Math.sqrt(sum);
  return norm ? vector.map((value) => value / norm) : vector.map(() => 0);
}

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

export function blendVectors(primary: readonly number[] | null, secondary: readonly number[] | null, primaryWeight = 0.4): number[] | null {
  if (!primary && !secondary) return null;
  if (!primary) return [...secondary!];
  if (!secondary || primary.length !== secondary.length) return [...primary];
  const a = normalize(primary);
  const b = normalize(secondary);
  const secondaryWeight = 1 - primaryWeight;
  return normalize(a.map((value, index) => value * primaryWeight + b[index] * secondaryWeight));
}

export function folderSimilarity(docVector: readonly number[], folder: FolderSignal): number {
  let best = -1;
  if (folder.vector?.length) best = Math.max(best, cosine(docVector, folder.vector));
  if (folder.nameVector?.length) best = Math.max(best, cosine(docVector, folder.nameVector));
  if (folder.memberVectors?.length) {
    const top = folder.memberVectors
      .map((member) => cosine(docVector, member))
      .sort((a, b) => b - a)
      .slice(0, TOP_NEIGHBOURS);
    const close = top.filter((score) => score >= top[0] - 0.15);
    const mean = close.reduce((acc, score) => acc + score, 0) / close.length;
    const adjusted = close.length === 1 && folder.memberVectors.length > 2 ? mean * 0.92 : mean;
    best = Math.max(best, adjusted);
  }
  return best;
}

export function rankFolders(vector: readonly number[], folders: readonly FolderSignal[], min: number, limit: number): Ranked[] {
  return folders
    .map((folder) => ({ id: folder.id, score: folderSimilarity(vector, folder) }))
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
    const members = [start];
    label[start] = -2;
    const queue = [start];
    while (queue.length) {
      const current = queue.shift()!;
      if (!core[current]) continue;
      for (const next of neighbours[current]) {
        if (label[next] !== -1) continue;
        const centre = centroid(members.map((index) => items[index].vector))!;
        if (cosine(items[next].vector, centre) < min) continue;
        label[next] = -2;
        members.push(next);
        queue.push(next);
      }
    }
    const finalCentre = centroid(members.map((index) => items[index].vector))!;
    const cohesive = members.filter((index) => cosine(items[index].vector, finalCentre) >= min);
    for (const index of members) label[index] = -1;
    if (cohesive.length < minSize) continue;
    const groupIndex = groups.length;
    for (const index of cohesive) label[index] = groupIndex;
    groups.push(cohesive.map((index) => items[index].id));
  }
  return { groups, waiting: items.filter((_, index) => label[index] === -1).map((item) => item.id) };
}

export function decide(input: {
  score: number;
  runnerUp?: number;
  top1: string;
  pick: string | null;
  sure: boolean;
  autoMin: number;
  autoMargin?: number;
}): Decision {
  if (!input.pick) return 'NONE';
  const margin = input.autoMargin ?? 0;
  const clearLead = input.runnerUp === undefined || input.score - input.runnerUp >= margin;
  return input.pick === input.top1 && input.sure && input.score >= input.autoMin && clearLead ? 'AUTO' : 'REVIEW';
}
