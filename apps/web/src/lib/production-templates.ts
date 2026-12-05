import { mkdir, readdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ProductionTemplateSchema, type ProductionTemplate } from '@m2v/schema';
import { resolveSynthesisEngine } from './mimo-tts';
import { voiceDirectoryName } from './voice-id';
import { SECRET_FIELD } from './audit';

export const MAX_PRODUCTION_TEMPLATES = 30;
export const ProductionTemplateInputSchema = ProductionTemplateSchema.omit({ id: true, createdAt: true, updatedAt: true });

export class ProductionTemplateError extends Error {
  constructor(message: string, readonly status = 400, readonly code?: string) {
    super(message);
  }
}

const StoreSchema = z.array(ProductionTemplateSchema).max(MAX_PRODUCTION_TEMPLATES);
const file = () => resolve(process.cwd(), '../..', 'data/settings/production-templates.json');

export async function readProductionTemplates(): Promise<ProductionTemplate[]> {
  try {
    return withDefault(StoreSchema.parse(JSON.parse(await readFile(file(), 'utf8'))));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

/** Exactly one template is the default; the newest one wins when the store has none. */
function withDefault(templates: ProductionTemplate[]) {
  if (!templates.length) return templates;
  if (!templates.some(template => template.isDefault)) templates[0] = { ...templates[0], isDefault: true };
  return templates;
}

const nameTaken = (templates: ProductionTemplate[], name: string, exceptId?: string) =>
  templates.some(template => template.id !== exceptId && template.name.toLowerCase() === name.toLowerCase());

const cleanName = (input: unknown) => {
  const name = typeof input === 'string' ? input.trim() : '';
  if (!name) throw new ProductionTemplateError('方案名称不能为空');
  if (name.length > 40) throw new ProductionTemplateError('方案名称最多 40 个字');
  return name;
};

async function writeStore(templates: ProductionTemplate[]) {
  const target = file();
  await mkdir(dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  await writeFile(temporary, JSON.stringify(templates, null, 2), 'utf8');
  await rename(temporary, target);
}

/** Creates or updates one template. Names are compared case-insensitively to avoid twin templates. */
export async function saveProductionTemplate(input: unknown, id?: string): Promise<ProductionTemplate> {
  const parsed = ProductionTemplateInputSchema.safeParse(input);
  if (!parsed.success) throw new ProductionTemplateError(parsed.error.issues[0]?.message ?? '制作方案内容无效');
  const value = parsed.data;
  const defaultProvided = Boolean(input && typeof input === 'object' && Object.prototype.hasOwnProperty.call(input, 'isDefault'));
  const templates = await readProductionTemplates();
  if (nameTaken(templates, value.name, id)) throw new ProductionTemplateError(`已存在名为「${value.name}」的方案，请换一个名称`, 409, 'duplicate_name');
  const index = id ? templates.findIndex(template => template.id === id) : -1;
  if (id && index < 0) throw new ProductionTemplateError('找不到这个制作方案，可能已被删除', 404);
  const now = new Date().toISOString();
  if (index >= 0) {
    const isDefault = defaultProvided ? value.isDefault : templates[index].isDefault;
    templates[index] = { ...templates[index], ...value, isDefault, updatedAt: now };
    if (isDefault) templates.forEach((template, at) => { if (at !== index) template.isDefault = false; });
    const next = withDefault(templates);
    await writeStore(next);
    return next[index];
  }
  if (templates.length >= MAX_PRODUCTION_TEMPLATES) throw new ProductionTemplateError(`制作方案最多保存 ${MAX_PRODUCTION_TEMPLATES} 个，请先删除不用的方案`, 409, 'limit_reached');
  const isDefault = value.isDefault || templates.length === 0;
  if (isDefault) templates.forEach(template => { template.isDefault = false; });
  const created: ProductionTemplate = { ...value, isDefault, id: randomUUID(), createdAt: now, updatedAt: now };
  const next = withDefault([created, ...templates]);
  await writeStore(next);
  return next[0];
}

export async function renameProductionTemplate(id: string, name: unknown): Promise<ProductionTemplate> {
  const templates = await readProductionTemplates();
  const index = templates.findIndex(template => template.id === id);
  if (index < 0) throw new ProductionTemplateError('找不到这个制作方案，可能已被删除', 404);
  const cleaned = cleanName(name);
  if (nameTaken(templates, cleaned, id)) throw new ProductionTemplateError(`已存在名为「${cleaned}」的方案，请换一个名称`, 409, 'duplicate_name');
  templates[index] = { ...templates[index], name: cleaned, updatedAt: new Date().toISOString() };
  await writeStore(templates);
  return templates[index];
}

const copyName = (base: string, attempt: number) => {
  const suffix = attempt === 1 ? ' 副本' : ` 副本 ${attempt}`;
  return `${base.slice(0, 40 - suffix.length).trimEnd()}${suffix}`;
};

export async function duplicateProductionTemplate(id: string): Promise<ProductionTemplate> {
  const templates = await readProductionTemplates();
  const source = templates.find(template => template.id === id);
  if (!source) throw new ProductionTemplateError('找不到这个制作方案，可能已被删除', 404);
  if (templates.length >= MAX_PRODUCTION_TEMPLATES) throw new ProductionTemplateError(`制作方案最多保存 ${MAX_PRODUCTION_TEMPLATES} 个，请先删除不用的方案`, 409, 'limit_reached');
  let name = copyName(source.name, 1);
  for (let attempt = 2; nameTaken(templates, name); attempt++) name = copyName(source.name, attempt);
  const now = new Date().toISOString();
  const copy: ProductionTemplate = { ...source, id: randomUUID(), name, isDefault: false, createdAt: now, updatedAt: now };
  await writeStore([copy, ...templates]);
  return copy;
}

export async function setDefaultProductionTemplate(id: string): Promise<ProductionTemplate> {
  const templates = await readProductionTemplates();
  const index = templates.findIndex(template => template.id === id);
  if (index < 0) throw new ProductionTemplateError('找不到这个制作方案，可能已被删除', 404);
  const now = new Date().toISOString();
  const next = templates.map((template, at) => ({ ...template, isDefault: at === index, updatedAt: at === index ? now : template.updatedAt }));
  await writeStore(next);
  return next[index];
}

export async function deleteProductionTemplate(id: string) {
  const templates = await readProductionTemplates();
  const next = withDefault(templates.filter(template => template.id !== id));
  if (next.length === templates.length) throw new ProductionTemplateError('找不到这个制作方案，可能已被删除', 404);
  await writeStore(next);
}

// ── #344 工作流模板：导入导出、敏感过滤与应用前依赖校验 ─────────────────────

/** 模板文件格式版本：导入高于它的整包拒绝；单模板 templateVersion 超前则跳过该条（版本兼容）。 */
export const TEMPLATE_FORMAT_VERSION = 1;

export type TemplateMissing = { field: string; message: string };
export type TemplateExportEnvelope = {
  format: 'm2v.production-templates';
  formatVersion: number;
  exportedAt: string;
  templates: ProductionTemplate[];
};
export type TemplateImportResult = {
  imported: ProductionTemplate[];
  skipped: { name: string; reason: string }[];
};

/** 导出深度过滤：敏感字段口径复用审计日志的 SECRET_FIELD（#368/#455 同一份，不写第二份）。 */
function stripSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSensitive);
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (SECRET_FIELD.test(key)) continue;
      output[key] = stripSensitive(item);
    }
    return output;
  }
  return value;
}

/** 导出单个（id）或全部模板为可再导入的 envelope；敏感字段深度剔除。 */
export async function exportProductionTemplates(id?: string): Promise<TemplateExportEnvelope> {
  const templates = await readProductionTemplates();
  const selected = id ? templates.filter(template => template.id === id) : templates;
  if (id && !selected.length) throw new ProductionTemplateError('找不到这个制作方案，可能已被删除', 404);
  return {
    format: 'm2v.production-templates',
    formatVersion: TEMPLATE_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    templates: selected.map(template => stripSensitive(template) as ProductionTemplate),
  };
}

/**
 * 导入：envelope 或裸数组/单对象。整包版本过新 → 400；单条无效（版本超前/字段非法/达上限）
 * 只跳过该条并给出原因，重名自动加「副本」——部分成功不作废其余条目。
 */
export async function importProductionTemplates(payload: unknown): Promise<TemplateImportResult> {
  const envelope = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  // 信封（带 format/formatVersion）先做整包版本检查，再看内容——版本过新要报「过新」而不是「缺数组」。
  if (envelope && ('formatVersion' in envelope || 'format' in envelope)) {
    const formatVersion = Number(envelope.formatVersion ?? 1);
    if (!Number.isInteger(formatVersion) || formatVersion < 1 || formatVersion > TEMPLATE_FORMAT_VERSION) {
      throw new ProductionTemplateError(`模板文件版本 ${formatVersion} 过新，请升级应用后再导入`, 400);
    }
  }
  const rawList: unknown[] | null = Array.isArray(payload) ? payload
    : Array.isArray(envelope?.templates) ? envelope!.templates as unknown[]
    : envelope?.template && typeof envelope.template === 'object' ? [envelope.template]
    : envelope && typeof envelope === 'object' && 'name' in envelope ? [envelope]
    : null;
  if (!rawList || !rawList.length) throw new ProductionTemplateError('导入内容无效：templates 为空或缺失');
  const result: TemplateImportResult = { imported: [], skipped: [] };
  let templates = await readProductionTemplates();
  for (const raw of rawList) {
    const label = raw && typeof raw === 'object' && typeof (raw as { name?: unknown }).name === 'string'
      ? (raw as { name: string }).name : '(未命名)';
    const rawVersion = Number((raw as { templateVersion?: unknown } | null)?.templateVersion ?? 1);
    if (!Number.isInteger(rawVersion) || rawVersion > TEMPLATE_FORMAT_VERSION) {
      result.skipped.push({ name: label, reason: `模板版本 ${rawVersion} 过新，当前支持到 ${TEMPLATE_FORMAT_VERSION}` });
      continue;
    }
    const parsed = ProductionTemplateInputSchema.safeParse(raw);
    if (!parsed.success) {
      result.skipped.push({ name: label, reason: parsed.error.issues[0]?.message ?? '模板内容无效' });
      continue;
    }
    if (templates.length >= MAX_PRODUCTION_TEMPLATES) {
      result.skipped.push({ name: label, reason: `已达上限 ${MAX_PRODUCTION_TEMPLATES} 个` });
      continue;
    }
    const value = parsed.data;
    let name = value.name;
    for (let attempt = 2; nameTaken(templates, name); attempt += 1) name = copyName(value.name, attempt);
    const now = new Date().toISOString();
    const created: ProductionTemplate = { ...value, name, isDefault: false, id: randomUUID(), createdAt: now, updatedAt: now };
    templates = [created, ...templates];
    result.imported.push(created);
  }
  if (result.imported.length) await writeStore(withDefault(templates));
  return result;
}

/**
 * #344 应用前依赖校验：缺失返回明确缺项，调用方必须在做任何修改之前拦截（422，零副作用）。
 * voiceId 判据与 voice/generate 的 readdir 一致；model 按引擎族校验本地模型文件/在线克隆配置。
 */
export async function validateTemplateDependencies(
  template: ProductionTemplate,
  options: { checkVoice?: boolean } = {},
): Promise<TemplateMissing[]> {
  const missing: TemplateMissing[] = [];
  const repoRoot = resolve(process.cwd(), '../..');
  if (options.checkVoice !== false && template.voiceId) {
    try {
      await readdir(resolve(repoRoot, 'data', 'voices', voiceDirectoryName(template.voiceId)));
    } catch {
      missing.push({ field: 'voiceId', message: `配音音色「${template.voiceId}」不存在（参考音频目录缺失）` });
    }
  }
  if (template.model === 'f5') {
    const modelDir = resolve(repoRoot, 'data', 'models', 'f5-tts', 'F5TTS_v1_Base');
    const absent: string[] = [];
    for (const name of ['model_1250000.safetensors', 'vocab.txt']) {
      try { await stat(resolve(modelDir, name)); } catch { absent.push(name); }
    }
    if (absent.length) missing.push({ field: 'model', message: '本地 F5 模型未安装（设置→模型下载）' });
  } else if (template.model === 'mimo') {
    try {
      const engine = await resolveSynthesisEngine();
      if (engine.provider !== 'mimo') {
        missing.push({ field: 'model', message: '未选择在线克隆方案（设置→语音克隆需选 MiMo 并填 API Key）' });
      }
    } catch (error) {
      // resolveSynthesisEngine 对「选了在线但缺地址/Key」给出精确缺项，原样透出。
      missing.push({ field: 'model', message: error instanceof Error ? error.message : 'MiMo 在线语音未配置' });
    }
  }
  return missing;
}
