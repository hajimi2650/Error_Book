import { AppError, trimTo } from './util.mjs';
import { MAX_TREE_NODES } from './config.mjs';

/**
 * Parse a user-authored Markdown outline.
 * Each non-empty line must be "- name"; depth is one Tab or two spaces per level.
 * Returns { roots, nodes, markdown }. Throws AppError with a line number on invalid input.
 */
export function parseTree(text) {
  if (typeof text !== 'string') {
    throw new AppError('TREE_INVALID', '知识点树内容必须是文本。');
  }
  const source = text.replace(/^\uFEFF/, '');
  const lines = source.split(/\r?\n/);
  const roots = [];
  const nodes = [];
  const pathStack = [];
  let prevLevel = -1;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    let line = lines[idx].replace(/\s+$/u, '');
    if (line.trim() === '') continue;

    const prefixMatch = /^[ \t]*/.exec(line);
    const prefix = prefixMatch ? prefixMatch[0] : '';
    const rest = line.slice(prefix.length);
    let level = 0;
    for (let i = 0; i < prefix.length;) {
      if (prefix[i] === '\t') {
        level += 1;
        i += 1;
      } else if (prefix[i] === ' ' && prefix[i + 1] === ' ') {
        level += 1;
        i += 2;
      } else {
        throw new AppError('TREE_INDENT', `第${lineNo}行：缩进必须是每级两个空格或一个 Tab。`, 400, { line: lineNo });
      }
    }

    if (!rest.startsWith('-')) {
      throw new AppError('TREE_SYNTAX', `第${lineNo}行：每行必须以「- 」开头，后续是知识点名称。`, 400, { line: lineNo });
    }
    const contentMatch = /^-\s+(.*)$/.exec(rest);
    const name = contentMatch ? contentMatch[1].trim() : '';
    if (!name) {
      throw new AppError('TREE_EMPTY_NODE', `第${lineNo}行：知识点名称不能为空（空节点）。`, 400, { line: lineNo });
    }
    if (name.length > 200) {
      throw new AppError('TREE_NAME_TOO_LONG', `第${lineNo}行：知识点名称过长（最多 200 个字符）。`, 400, { line: lineNo });
    }
    if (level > prevLevel + 1) {
      throw new AppError('TREE_INDENT_JUMP', `第${lineNo}行：缩进跳级，从第 ${prevLevel + 1} 级跳到了第 ${level + 1} 级。`, 400, { line: lineNo });
    }
    if (level > 0 && !pathStack[level - 1]) {
      throw new AppError('TREE_INDENT_JUMP', `第${lineNo}行：缩进跳级，找不到上一级知识点。`, 400, { line: lineNo });
    }

    const parent = level > 0 ? pathStack[level - 1] : null;
    const siblings = parent ? parent.children : roots;
    const duplicate = siblings.find((n) => n.name === name);
    if (duplicate) {
      throw new AppError('TREE_DUPLICATE', `第${lineNo}行：同级重名「${name}」，第${duplicate.line}行已经出现过。`, 400, { line: lineNo });
    }
    const parentPath = parent ? parent.path : [];
    const node = {
      name,
      depth: level,
      path: [...parentPath, name],
      line: lineNo,
      children: [],
    };
    siblings.push(node);
    nodes.push(node);
    pathStack.length = level;
    pathStack.push(node);
    prevLevel = level;
    if (nodes.length > MAX_TREE_NODES) {
      throw new AppError('TREE_TOO_LARGE', `知识点树节点过多，最多 ${MAX_TREE_NODES} 个节点。`, 400);
    }
  }

  if (!roots.length) {
    throw new AppError('TREE_EMPTY', '知识点树不能为空，至少写一个以「- 」开头的知识点。');
  }
  return { roots, nodes, markdown: serializeTree(roots) };
}

export function serializeTree(roots) {
  const out = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      out.push(`${'  '.repeat(depth)}- ${node.name}`);
      walk(node.children, depth + 1);
    }
  };
  walk(roots, 0);
  return `${out.join('\n')}\n`;
}

export function publicTreeNodes(parsed) {
  return parsed.nodes.map((n) => ({
    name: n.name,
    depth: n.depth,
    path: n.path,
    line: n.line,
    hasChildren: n.children.length > 0,
  }));
}

export function pathKey(pathArr) {
  return JSON.stringify(pathArr);
}

export function findNode(parsed, pathArr) {
  const key = pathKey(pathArr);
  return parsed.nodes.find((n) => pathKey(n.path) === key) || null;
}

export function assertValidCategoryPath(parsed, pathArr) {
  if (!Array.isArray(pathArr) || !pathArr.length || !pathArr.every((p) => typeof p === 'string' && p.trim())) {
    throw new AppError('CATEGORY_INVALID', '主分类或辅助标签必须是知识点树中的节点。');
  }
  const found = findNode(parsed, pathArr.map((p) => p.trim()));
  if (!found) {
    throw new AppError('CATEGORY_NOT_FOUND', `知识点「${pathArr.join(' / ')}」不在当前知识点树中。`);
  }
  return found.path;
}

function isSubsequence(shortList, longList) {
  let i = 0;
  for (const item of longList) {
    if (i < shortList.length && pathKey(item) === pathKey(shortList[i])) i += 1;
  }
  return i === shortList.length;
}

/** Once a subject has questions, old nodes must remain in the same order, and new nodes may only be added. */
export function assertAppendOnly(oldParsed, newParsed) {
  const oldPaths = oldParsed.nodes.map((n) => n.path);
  const newPaths = newParsed.nodes.map((n) => n.path);
  if (isSubsequence(oldPaths, newPaths)) return;

  const newKeys = new Set(newPaths.map(pathKey));
  const removed = oldPaths.find((p) => !newKeys.has(pathKey(p)));
  if (removed) {
    throw new AppError('TREE_APPEND_ONLY', `已有题目后只能追加新节点；原有节点「${removed.join(' / ')}」被删除、改名或移动了。请保留原有节点并只添加新行。`, 400);
  }
  throw new AppError('TREE_APPEND_ONLY', '已有题目后只能追加新节点；原有节点的先后顺序不能改变。请保持已有行的顺序，只添加新节点。', 400);
}

export function categoryLabel(pathArr) {
  return Array.isArray(pathArr) ? pathArr.join(' / ') : String(pathArr ?? '');
}

export function treeToText(parsed) { return parsed.markdown; }
