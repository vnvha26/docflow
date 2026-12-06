import { randomUUID } from 'node:crypto';
import { centroid, clusterNew, cosine, decide, FolderSignal, rankFolders } from './organize-math';

export interface PlanDoc { id: string; title: string; text: string; vector: number[] }
export interface FolderMember { title: string; vector: number[] }
export interface PlanFolder {
  id: string;
  path: string;
  purpose: string | null;
  vector: number[] | null;
  nameVector?: number[] | null;
  members?: FolderMember[];
  samples: string[];
  canNest?: boolean;
}
export interface PendingGroup { groupKey: string; name: string; parentId: string | null; vector: number[] }
export interface OrganizeSettings { matchMin: number; autoMin: number; autoMargin?: number; clusterMin: number; shortlist: number }
export interface FolderPick { folderId: string | null; sure: boolean; reason: string }
export interface GroupName { name: string; parentId: string | null }

export interface Asker {
  pickFolder(doc: PlanDoc, choices: PlanFolder[]): Promise<FolderPick>;
  nameGroup(docs: PlanDoc[], folders: PlanFolder[]): Promise<GroupName>;
}

export interface PlannedMove { documentId: string; folderId: string; score: number; reason: string | null; mode: 'AUTO' | 'REVIEW' }
export interface PlannedGroup { groupKey: string; name: string; parentId: string | null; documentIds: string[]; score: number }
export interface Plan { moves: PlannedMove[]; groups: PlannedGroup[]; done: string[]; waiting: string[] }

const SAMPLE_LIMIT = 3;

function closestSamples(docVector: readonly number[], folder: PlanFolder): string[] {
  if (!folder.members?.length) return folder.samples;
  return [...folder.members]
    .sort((a, b) => cosine(docVector, b.vector) - cosine(docVector, a.vector))
    .slice(0, SAMPLE_LIMIT)
    .map((member) => member.title);
}

function toSignal(folder: PlanFolder): FolderSignal | null {
  const memberVectors = folder.members?.map((member) => member.vector);
  if (!folder.vector && !folder.nameVector && !memberVectors?.length) return null;
  return { id: folder.id, vector: folder.vector, nameVector: folder.nameVector, memberVectors };
}

export async function planOrganize(
  docs: readonly PlanDoc[], folders: readonly PlanFolder[], rejected: ReadonlyMap<string, ReadonlySet<string>>,
  pending: readonly PendingGroup[], settings: OrganizeSettings, ask: Asker, canWait: (documentId: string) => boolean = () => false,
): Promise<Plan> {
  const plan: Plan = { moves: [], groups: [], done: [], waiting: [] };
  const signals = folders.flatMap((folder) => {
    const signal = toSignal(folder);
    return signal ? [signal] : [];
  });
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const unmatched: PlanDoc[] = [];
  for (const doc of docs) {
    plan.done.push(doc.id);
    const refused = rejected.get(doc.id);
    const ranked = rankFolders(doc.vector, signals.filter((signal) => !refused?.has(signal.id)), settings.matchMin, settings.shortlist);
    if (!ranked.length) {
      unmatched.push(doc);
      continue;
    }
    const choices = ranked.map((item) => {
      const folder = byId.get(item.id)!;
      return { ...folder, samples: closestSamples(doc.vector, folder) };
    });
    const pick = await ask.pickFolder(doc, choices);
    const chosen = ranked.find((item) => item.id === pick.folderId);
    const overall = rankFolders(doc.vector, signals, settings.matchMin, 2);
    const top1 = overall[0]?.id ?? '';
    const runnerUp = overall[1]?.score;
    const decision = chosen
      ? decide({ score: chosen.score, runnerUp, top1, pick: chosen.id, sure: pick.sure, autoMin: settings.autoMin, autoMargin: settings.autoMargin })
      : 'NONE';
    if (decision === 'NONE' || !chosen) {
      unmatched.push(doc);
      continue;
    }
    plan.moves.push({ documentId: doc.id, folderId: chosen.id, score: round(chosen.score), reason: pick.reason.trim() || null, mode: decision });
  }
  const loose: PlanDoc[] = [];
  for (const doc of unmatched) {
    const best = pending
      .map((group) => ({ group, score: cosine(doc.vector, group.vector) }))
      .filter((item) => item.score >= settings.clusterMin)
      .sort((a, b) => b.score - a.score)[0];
    if (!best) {
      loose.push(doc);
      continue;
    }
    const joined = plan.groups.find((group) => group.groupKey === best.group.groupKey);
    if (joined) joined.documentIds.push(doc.id);
    else plan.groups.push({ groupKey: best.group.groupKey, name: best.group.name, parentId: best.group.parentId, documentIds: [doc.id], score: round(best.score) });
  }
  const { groups, waiting } = clusterNew(loose, settings.clusterMin);
  const nestable = folders.filter((folder) => folder.canNest !== false);
  for (const id of waiting.filter(canWait)) {
    plan.waiting.push(id);
    plan.done = plan.done.filter((done) => done !== id);
  }
  for (const ids of groups) {
    const members = ids.map((id) => loose.find((doc) => doc.id === id)!);
    const named = await ask.nameGroup(members, nestable);
    const name = named.name.trim();
    if (!name) continue;
    const parentId = nestable.some((folder) => folder.id === named.parentId) ? named.parentId : null;
    const centre = centroid(members.map((member) => member.vector))!;
    const score = Math.min(...members.map((member) => cosine(member.vector, centre)));
    plan.groups.push({ groupKey: randomUUID(), name, parentId, documentIds: ids, score: round(score) });
  }
  return plan;
}

const round = (value: number) => Math.round(Math.max(-1, Math.min(1, value)) * 1000) / 1000;
