import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
export const CODE_APP_DIR = path.resolve(SERVER_DIR, '..');
export const PROJECT_ROOT = process.env.APP_ROOT ? path.resolve(process.env.APP_ROOT) : path.resolve(CODE_APP_DIR, '..');

export const APP_ID = 'shu2-wrongbook';
export const APP_NAME = '错题系统';
export const APP_VERSION = '0.4.0';
export const FORMAT_VERSION = 1;
export const DEFAULT_PORT = 47821;
export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_IMAGES_PER_QUESTION = 9;
export const MAX_NOTE_IMAGES = 9;
export const MAX_NOTE_HTML_LENGTH = 500000;
export const MAX_NOTE_TEXT_LENGTH = 100000;
export const MAX_SOURCE_LENGTH = 500;
export const MAX_ERROR_REASON_LENGTH = 5000;
export const MAX_FEEDBACK_NOTE_LENGTH = 1000;
export const MAX_TREE_NODES = 3000;
export const MAX_IMPORT_PACKAGE_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_ISOLATION_DAYS = 3;
export const MAX_ISOLATION_DAYS = 30;

export function normalizeIsolationDays(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_ISOLATION_DAYS ? value : DEFAULT_ISOLATION_DAYS;
}

export const OFFICIAL_PRICES = {
  'deepseek-flash': {
    peak: { cache_hit: 0.04, cache_miss: 2, output: 8 },
    offpeak: { cache_hit: 0.02, cache_miss: 1, output: 4 },
  },
  'deepseek-v4-pro': {
    peak: { cache_hit: 0.30, cache_miss: 9, output: 27 },
    offpeak: { cache_hit: 0.15, cache_miss: 4.5, output: 13.5 },
  },
};

export const PRICE_CHECK_DATE = '2027-01-01';
export const PRICING_DOC_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing/';

export const DEFAULT_PRICES = structuredClone(OFFICIAL_PRICES['deepseek-flash']);

export const DEFAULT_SETTINGS = {
  theme: 'dark',
  last_subject_id: null,
  backup_keep: 30,
  weight_hint_seen: false,
  countdown: null,
  question_sort: 'recent_done',
  note_image_view: 'list',
  ai: {
    base_url: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    monthly_limit_cny: 10,
    prices: DEFAULT_PRICES,
  },
};

export const BACKUP_KIND_LABELS = {
  draw: '抽题前',
  extra_draw: '加练抽题前',
  done: '完成题目',
  feedback: '提交反馈',
  upload: '上传错题',
  edit_question: '编辑错题',
  delete_question: '删除错题前',
  add_images: '添加图片',
  delete_image: '删除图片',
  save_note: '保存笔记',
  clear_note: '清空笔记',
  undo_weight: '撤回权重修改',
  manual_weight: '手动修改权重',
  import_tree: '导入知识点树',
  report_generate: '生成月报',
  report_retry_ai: '重试月报 AI',
  recycle_clear: '清空图片回收站',
  restore_safety: '恢复前备份',
  pre_restore: '恢复前备份',
  import_pre: '导入前备份',
  schema_migration: '数据库升级前',
};

export function resolvePaths(root = PROJECT_ROOT) {
  return {
    root,
    dataDir: path.join(root, 'data'),
    subjectsDir: path.join(root, 'data', 'subjects'),
    settingsFile: path.join(root, 'data', 'settings.json'),
    secretsFile: path.join(root, 'data', 'secrets.json'),
    usageFile: path.join(root, 'data', 'usage.jsonl'),
    backupsRoot: path.join(root, 'backups'),
    deletedSubjectsDir: path.join(root, 'backups', 'deleted_subjects'),
    importBeforeDir: path.join(root, 'backups', 'import_before'),
    exportsDir: path.join(root, 'exports'),
    logsDir: path.join(root, 'logs'),
    importTempDir: path.join(root, '.import-tmp'),
    webDir: path.join(CODE_APP_DIR, 'web'),
    promptsDir: path.join(CODE_APP_DIR, 'prompts'),
  };
}

export function cloneDefaults() {
  return structuredClone(DEFAULT_SETTINGS);
}
