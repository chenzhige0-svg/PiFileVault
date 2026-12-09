import {
  isSafeRelativePath,
  toPosixPath,
  type DirectoryGovernanceConfig,
  type DirectorySnapshot,
} from "@pifv/shared";

const NEW_DIR_NAME_PATTERN = /^[A-Z][A-Za-z0-9]*$/;
const MAX_NEW_DIR_NAME_LENGTH = 40;

const RESERVED_NEW_DIR_NAMES = new Set([
  "workspace",
  "review",
  "trash",
  "inbox",
  "unsorted",
  "temp",
  "tmp",
  "misc",
  "other",
  "new",
  "newfolder",
]);

/**
 * Canonical tokens for common English/Chinese variants. The compare is
 * intentionally conservative: it catches obvious translation, plural and
 * abbreviation splits, while the prompt still carries the semantic judgement.
 */
const TOKEN_ALIASES: Record<string, string> = {
  ai: "artificialintelligence",
  artificialintelligence: "artificialintelligence",
  人工智能: "artificialintelligence",
  ml: "machinelearning",
  machinelearning: "machinelearning",
  机器学习: "machinelearning",
  doc: "document",
  docs: "document",
  document: "document",
  documents: "document",
  文档: "document",
  资料: "document",
  文件: "document",
  image: "image",
  images: "image",
  img: "image",
  pic: "image",
  pics: "image",
  photo: "image",
  photos: "image",
  picture: "image",
  pictures: "image",
  图片: "image",
  照片: "image",
  图像: "image",
  video: "video",
  videos: "video",
  movie: "video",
  movies: "video",
  视频: "video",
  影片: "video",
  audio: "audio",
  audios: "audio",
  music: "audio",
  sound: "audio",
  sounds: "audio",
  音频: "audio",
  音乐: "audio",
  paper: "paper",
  papers: "paper",
  article: "paper",
  articles: "paper",
  论文: "paper",
  文章: "paper",
  code: "code",
  codes: "code",
  代码: "code",
  finance: "finance",
  financial: "finance",
  财务: "finance",
  invoice: "invoice",
  invoices: "invoice",
  发票: "invoice",
  receipt: "receipt",
  receipts: "receipt",
  收据: "receipt",
  bill: "bill",
  bills: "bill",
  账单: "bill",
  career: "career",
  求职: "career",
  resume: "resume",
  resumes: "resume",
  cv: "resume",
  简历: "resume",
  personal: "personal",
  private: "personal",
  个人: "personal",
  证件: "personal",
  software: "software",
  app: "application",
  apps: "application",
  application: "application",
  applications: "application",
  软件: "software",
  design: "design",
  设计: "design",
  archive: "archive",
  archives: "archive",
  归档: "archive",
  压缩包: "archive",
  installer: "installer",
  installers: "installer",
  setup: "installer",
  安装包: "installer",
  manual: "manual",
  manuals: "manual",
  手册: "manual",
  说明书: "manual",
  font: "font",
  fonts: "font",
  字体: "font",
  subtitle: "subtitle",
  subtitles: "subtitle",
  字幕: "subtitle",
  spreadsheet: "spreadsheet",
  spreadsheets: "spreadsheet",
  表格: "spreadsheet",
  presentation: "presentation",
  presentations: "presentation",
  演示: "presentation",
  contract: "contract",
  contracts: "contract",
  agreement: "contract",
  agreements: "contract",
  nda: "contract",
  合同: "contract",
  协议: "contract",
  book: "book",
  books: "book",
  ebook: "book",
  ebooks: "book",
  书籍: "book",
  电子书: "book",
  图书: "book",
  note: "note",
  notes: "note",
  memo: "note",
  memos: "note",
  minutes: "note",
  笔记: "note",
  备忘: "note",
  纪要: "note",
  screenshot: "screenshot",
  screenshots: "screenshot",
  capture: "screenshot",
  captures: "screenshot",
  screencap: "screenshot",
  截图: "screenshot",
  截屏: "screenshot",
  tax: "tax",
  taxes: "tax",
  taxation: "tax",
  税务: "tax",
  税单: "tax",
  report: "report",
  reports: "report",
  summary: "report",
  报告: "report",
  汇报: "report",
  总结: "report",
  meeting: "meeting",
  meetings: "meeting",
  会议: "meeting",
  course: "course",
  courses: "course",
  lecture: "course",
  lectures: "course",
  tutorial: "course",
  tutorials: "course",
  课程: "course",
  课件: "course",
  教程: "course",
  template: "template",
  templates: "template",
  模板: "template",
  project: "project",
  projects: "project",
  项目: "project",
  backup: "backup",
  backups: "backup",
  备份: "backup",
  certificate: "certificate",
  certificates: "certificate",
  credential: "certificate",
  credentials: "certificate",
  证书: "certificate",
  凭证: "certificate",
  medical: "medical",
  health: "medical",
  病历: "medical",
  体检: "medical",
  医疗: "medical",
  web: "web",
  webpage: "web",
  webpages: "web",
  网页: "web",
};

/**
 * Extra words that do not change a directory's meaning. "AI" and "AI资料"
 * should collide; "Documents" and "DocumentTemplates" should not.
 */
const GENERIC_TOKENS = new Set([
  "document",
  "file",
  "data",
  "archive",
  "backup",
  "old",
  "new",
  "temp",
  "misc",
  "other",
  "stuff",
  "collection",
  "library",
  "general",
  "personal",
]);

/**
 * True synonyms of a top-level domain. Subtypes such as "Invoices" under
 * Finance or "Resumes" under Career are legitimate second-level directories,
 * so they are deliberately absent from this map.
 */
const TOP_LEVEL_EQUIVALENTS: Record<string, string> = {
  documents: "documents",
  doc: "documents",
  docs: "documents",
  文档: "documents",
  资料: "documents",
  文件: "documents",
  media: "media",
  媒体: "media",
  archives: "archives",
  archive: "archives",
  归档: "archives",
  压缩包: "archives",
  software: "software",
  软件: "software",
  design: "design",
  设计: "design",
  code: "code",
  代码: "code",
  finance: "finance",
  财务: "finance",
  career: "career",
  职业: "career",
  personal: "personal",
  个人: "personal",
};

export interface DirectoryGovernanceInput {
  targetDir: string;
  workspaceDir: string;
  existingDirs: readonly DirectorySnapshot[];
  confidence: number;
  policy: DirectoryGovernanceConfig;
  /** What the model claimed. The filesystem map remains authoritative. */
  modelClaimedNewDir?: boolean;
}

export interface DirectoryGovernanceResult {
  /** Canonical path; may be re-cased to match an existing directory. */
  targetDir: string;
  isNewDir: boolean;
  allowed: boolean;
  review: boolean;
  reasons: string[];
  suggestedNewDir?: string;
}

/** Removes empty and `.` segments without hiding `..` from the safety check. */
export function normalizeTargetDir(value: string): string {
  return toPosixPath(value)
    .trim()
    .split("/")
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

export function isInsideWorkspaceDir(targetDir: string, workspaceDir: string): boolean {
  if (!isSafeRelativePath(targetDir)) return false;
  const target = normalizeTargetDir(targetDir).toLowerCase();
  const workspace = normalizeTargetDir(workspaceDir).toLowerCase();
  return target === workspace || target.startsWith(`${workspace}/`);
}

/** Canonical word tokens used to detect "same meaning, different spelling". */
export function directoryNameTokens(name: string, extraAliases?: Readonly<Record<string, string>>): string[] {
  const normalized = name.normalize("NFKC").trim();
  const wholeLower = normalized.toLowerCase();
  const whole = extraAliases?.[wholeLower] ?? TOKEN_ALIASES[wholeLower];
  if (whole) return [whole];

  return rawTokens(normalized)
    .map((token) => extraAliases?.[token] ?? TOKEN_ALIASES[token] ?? token)
    .map(singularize)
    .filter(Boolean);
}

export function directoryNameKey(name: string, extraAliases?: Readonly<Record<string, string>>): string {
  return directoryNameTokens(name, extraAliases).join("");
}

function buildExtraAliases(groups?: readonly (readonly string[])[]): Record<string, string> | undefined {
  if (!groups || groups.length === 0) return undefined;
  const aliases: Record<string, string> = {};
  groups.forEach((group, idx) => {
    const first = group[0]?.normalize("NFKC").trim().toLowerCase();
    if (!first) return;
    const canonical = TOKEN_ALIASES[first] ?? singularize(first) ?? `group${idx}`;
    for (const term of group) {
      const normalized = term.normalize("NFKC").trim().toLowerCase();
      if (!normalized) continue;
      aliases[normalized] = canonical;
      const singular = singularize(normalized);
      if (singular) aliases[singular] = canonical;
    }
  });
  return Object.keys(aliases).length > 0 ? aliases : undefined;
}

/**
 * True when two directory names are the same concept: exact case/format
 * variants, singular/plural, separators, common abbreviations, or a name plus
 * a generic qualifier ("AI" vs "AI资料").
 */
export function areDirectoryNamesEquivalent(
  left: string,
  right: string,
  extraSynonymGroups?: readonly (readonly string[])[],
): boolean {
  const extraAliases = buildExtraAliases(extraSynonymGroups);
  const leftTokens = new Set(directoryNameTokens(left, extraAliases));
  const rightTokens = new Set(directoryNameTokens(right, extraAliases));
  if (leftTokens.size === 0 || rightTokens.size === 0) return false;

  if (leftTokens.size === rightTokens.size && [...leftTokens].every((token) => rightTokens.has(token))) {
    return true;
  }
  if (directoryNameKey(left, extraAliases) === directoryNameKey(right, extraAliases)) return true;

  const [small, large] =
    leftTokens.size <= rightTokens.size ? [leftTokens, rightTokens] : [rightTokens, leftTokens];
  if (![...small].every((token) => large.has(token))) return false;
  const extra = [...large].filter((token) => !small.has(token));
  return extra.length > 0 && extra.every((token) => GENERIC_TOKENS.has(token));
}

/**
 * Validates untrusted router output for workspace growth.
 *
 * Existing directories keep the normal confidence threshold. A new directory
 * may be an allow-listed top-level or a second-level child. It must use one
 * canonical ASCII name, carry `isNewDir: true`, and clear the higher confidence
 * bar. `requireConfirmationForNewDirs` parks accepted growth in `_Review`.
 */
export function evaluateDirectoryTarget(input: DirectoryGovernanceInput): DirectoryGovernanceResult {
  const targetDir = normalizeTargetDir(input.targetDir);
  const workspaceDir = normalizeTargetDir(input.workspaceDir);
  const reasons: string[] = [];

  if (!isInsideWorkspaceDir(targetDir, workspaceDir)) {
    return {
      targetDir,
      isNewDir: false,
      allowed: false,
      review: true,
      reasons: [`Target directory "${input.targetDir}" is outside ${workspaceDir}`],
    };
  }

  const existingByPath = new Map<string, DirectorySnapshot>();
  for (const directory of input.existingDirs) {
    existingByPath.set(normalizeTargetDir(directory.path).toLowerCase(), directory);
  }

  const existing = existingByPath.get(targetDir.toLowerCase());
  if (existing) {
    const canonical = normalizeTargetDir(existing.path);
    if (canonical !== targetDir) {
      reasons.push(`Normalized target directory "${targetDir}" to existing "${canonical}"`);
    }
    if (input.modelClaimedNewDir === true) {
      reasons.push(`Model marked "${canonical}" as new, but it already exists; reusing it`);
    }
    return { targetDir: canonical, isNewDir: false, allowed: true, review: false, reasons };
  }

  const segments = targetDir.split("/");
  const workspaceDepth = workspaceDir.split("/").length;
  const depth = segments.length;
  const relativeDepth = depth - workspaceDepth + 1;
  const expectedDepth = workspaceDepth + 2;
  const allowlist = new Set(input.policy.topLevelAllowlist.map((name) => name.toLowerCase()));
  const requestedTopLevelName = segments[workspaceDepth] ?? "";
  // Re-case an allow-listed top-level to its configured spelling.
  const topLevelName =
    input.policy.topLevelAllowlist.find(
      (name) => name.toLowerCase() === requestedTopLevelName.toLowerCase(),
    ) ?? requestedTopLevelName;
  const isTopLevelRequest = depth === workspaceDepth + 1;
  const parentPath = segments.slice(0, workspaceDepth + 1).join("/");
  const newName = isTopLevelRequest ? topLevelName : (segments[depth - 1] ?? "");
  const parent = existingByPath.get(parentPath.toLowerCase());
  // Keep the requested path (apart from casing) even when it is rejected.
  const canonicalSegments = [...segments];
  if (canonicalSegments.length > workspaceDepth) canonicalSegments[workspaceDepth] = topLevelName;
  const actualParentPath = canonicalSegments.slice(0, -1).join("/");
  const actualParent = existingByPath.get(actualParentPath.toLowerCase());
  const canonicalParent = actualParent ? normalizeTargetDir(actualParent.path) : actualParentPath;
  const canonicalTarget = actualParentPath && newName ? `${canonicalParent}/${newName}` : targetDir;

  if (!input.policy.enabled) {
    return {
      targetDir: canonicalTarget,
      isNewDir: true,
      allowed: true,
      review: false,
      reasons: [`Directory governance is disabled; allowing new directory "${canonicalTarget}"`],
    };
  }

  const structuralReasons: string[] = [];
  const policyReasons: string[] = [];
  const addStructural = (reason: string): void => {
    if (!structuralReasons.includes(reason)) structuralReasons.push(reason);
  };
  const addPolicy = (reason: string): void => {
    if (!policyReasons.includes(reason)) policyReasons.push(reason);
  };

  if (relativeDepth > input.policy.maxDepth) {
    addStructural(`New directory depth ${relativeDepth} exceeds maxDepth ${input.policy.maxDepth}`);
  }
  if (depth > expectedDepth) {
    const shape = `${workspaceDir}/<TopLevel>[/<NewName>]`;
    addStructural(`New directories must match "${shape}" (depth ${expectedDepth})`);
  }

  if (!topLevelName) {
    addStructural(`New directory "${targetDir}" has no top-level domain`);
  } else if (!allowlist.has(topLevelName.toLowerCase())) {
    addStructural(`Top-level domain "${topLevelName}" is not in directoryGovernance.topLevelAllowlist`);
  }
  // A missing allow-listed top-level is created with the child; others were rejected above.

  // "Archive" next to an existing top-level "Archives" is the same split one level up.
  const existingTopLevels = input.existingDirs
    .map((directory) => normalizeTargetDir(directory.path))
    .filter((path) => path.toLowerCase().startsWith(`${workspaceDir.toLowerCase()}/`))
    .filter((path) => path.split("/").length === workspaceDepth + 1)
    .map((path) => path.split("/").at(-1) ?? "")
    .filter(Boolean);
  for (const existingTop of existingTopLevels) {
    if (areTopLevelNamesEquivalent(newName, existingTop)) {
      addStructural(`New directory "${newName}" duplicates top-level domain "${existingTop}"`);
      break;
    }
  }

  const nameIssues = validateNewDirName(newName);
  for (const issue of nameIssues) addStructural(issue);

  if (parent && newName) {
    const parentKey = parentPath.toLowerCase();
    for (const sibling of input.existingDirs) {
      const siblingPath = normalizeTargetDir(sibling.path);
      const slash = siblingPath.lastIndexOf("/");
      if (slash <= 0) continue;
      if (siblingPath.slice(0, slash).toLowerCase() !== parentKey) continue;
      const siblingName = siblingPath.slice(slash + 1);
      if (areDirectoryNamesEquivalent(newName, siblingName, input.policy.synonymGroups)) {
        addStructural(`New directory "${newName}" is a near-duplicate of existing "${siblingPath}"`);
      }
    }
  }

  if (input.modelClaimedNewDir !== true) {
    addPolicy(`New directory requests must set isNewDir=true`);
  }

  if (input.policy.requireConfirmationForNewDirs) {
    addPolicy(`New directory "${canonicalTarget}" requires user confirmation; parked in _Review`);
  } else if (input.confidence < input.policy.newDirConfidenceThreshold) {
    addPolicy(
      `New directory confidence ${input.confidence.toFixed(2)} is below ` +
        `newDirConfidenceThreshold ${input.policy.newDirConfidenceThreshold.toFixed(2)}`,
    );
  }

  if (structuralReasons.length > 0) {
    // Never expose an invalid path as an approvable suggestion.
    structuralReasons.push(`Requested new directory was rejected: ${canonicalTarget}`);
    return {
      targetDir: canonicalTarget,
      isNewDir: true,
      allowed: false,
      review: true,
      reasons: [...structuralReasons, ...policyReasons],
    };
  }

  if (policyReasons.length > 0) {
    policyReasons.push(`Suggested new directory: ${canonicalTarget}`);
    return {
      targetDir: canonicalTarget,
      isNewDir: true,
      allowed: false,
      review: true,
      reasons: policyReasons,
      suggestedNewDir: canonicalTarget,
    };
  }

  return {
    targetDir: canonicalTarget,
    isNewDir: true,
    allowed: true,
    review: false,
    reasons: [`New directory "${canonicalTarget}" passed directory governance`],
  };
}

function rawTokens(name: string): string[] {
  const spaced = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([\u3400-\u9fff])([A-Za-z0-9])/g, "$1 $2")
    .replace(/([A-Za-z0-9])([\u3400-\u9fff])/g, "$1 $2");
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9\u3400-\u9fff]+/u)
    .filter(Boolean);
}

function surfaceNameKey(name: string): string {
  return rawTokens(name.normalize("NFKC").trim()).map(singularize).join("");
}

function areTopLevelNamesEquivalent(left: string, right: string): boolean {
  const leftKey = TOP_LEVEL_EQUIVALENTS[left.normalize("NFKC").trim().toLowerCase()];
  const rightKey = TOP_LEVEL_EQUIVALENTS[right.normalize("NFKC").trim().toLowerCase()];
  if (leftKey && rightKey) return leftKey === rightKey;
  return surfaceNameKey(left) === surfaceNameKey(right);
}

function singularize(token: string): string {
  if (token.length <= 3) return token;
  if (token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (/(ses|xes|zes|ches|shes)$/.test(token)) return token.slice(0, -2);
  if (token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function validateNewDirName(name: string): string[] {
  const issues: string[] = [];
  if (!name) {
    issues.push("New directory name is empty");
    return issues;
  }
  if (!NEW_DIR_NAME_PATTERN.test(name)) {
    issues.push(
      `New directory name "${name}" must start with an uppercase letter and contain only ASCII letters/digits ` +
        `(no spaces, hyphens, underscores, dots, or Chinese characters)`,
    );
  }
  if (name.length > MAX_NEW_DIR_NAME_LENGTH) {
    issues.push(`New directory name "${name}" exceeds ${MAX_NEW_DIR_NAME_LENGTH} characters`);
  }
  if (RESERVED_NEW_DIR_NAMES.has(name.toLowerCase())) {
    issues.push(`New directory name "${name}" is reserved`);
  }
  return issues;
}
