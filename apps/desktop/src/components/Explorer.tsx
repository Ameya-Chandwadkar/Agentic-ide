import { askText } from '../lib/dialogs.js';
import { baseName, dirName } from '../lib/language.js';
import { useApp } from '../state/store.js';

function Node({
  path,
  name,
  kind,
  depth,
}: {
  path: string;
  name: string;
  kind: 'file' | 'dir';
  depth: number;
}) {
  const expanded = useApp((s) => s.expanded[path] ?? false);
  const children = useApp((s) => s.tree[path]);
  const active = useApp((s) => s.activeTab === path);
  const changed = useApp((s) => s.changes.some((c) => c.path === path));
  const { toggleDir, openFile, createEntry, renameEntry, deleteEntry } = useApp.getState();

  const dir = kind === 'dir';
  const prefix = (p: string) => (p === '' ? '' : `${p}/`);

  return (
    <li>
      <div
        className={`tree-row${active ? ' active' : ''}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => (dir ? void toggleDir(path) : void openFile(path))}
        role="treeitem"
        aria-expanded={dir ? expanded : undefined}
        aria-selected={active}
      >
        <span className="tree-icon">{dir ? (expanded ? '▾' : '▸') : '·'}</span>
        <span className="tree-name">{name}</span>
        {changed && <span className="badge-dot" title="Changed by the agent, awaiting review" />}
        <span className="tree-actions" onClick={(e) => e.stopPropagation()}>
          {dir && (
            <>
              <button
                type="button"
                className="icon"
                title="New file"
                onClick={async () => {
                  const n = await askText('New file', '', 'Create');
                  if (n) await createEntry(`${prefix(path)}${n}`, 'file');
                  if (n && !expanded) await toggleDir(path);
                }}
              >
                ＋
              </button>
              <button
                type="button"
                className="icon"
                title="New folder"
                onClick={async () => {
                  const n = await askText('New folder', '', 'Create');
                  if (n) await createEntry(`${prefix(path)}${n}`, 'dir');
                  if (n && !expanded) await toggleDir(path);
                }}
              >
                ▣
              </button>
            </>
          )}
          <button
            type="button"
            className="icon"
            title="Rename"
            onClick={async () => {
              const n = await askText('Rename', baseName(path), 'Rename');
              if (n && n !== name) await renameEntry(path, `${prefix(dirName(path))}${n}`);
            }}
          >
            ✎
          </button>
          <button
            type="button"
            className="icon"
            title="Delete"
            onClick={() => void deleteEntry(path)}
          >
            🗑
          </button>
        </span>
      </div>
      {dir && expanded && (
        <ul role="group">
          {children === undefined && (
            <li className="tree-loading" style={{ paddingLeft: 22 + depth * 14 }}>
              Loading…
            </li>
          )}
          {children?.map((c) => (
            <Node key={c.path} path={c.path} name={c.name} kind={c.kind} depth={depth + 1} />
          ))}
          {children?.length === 0 && (
            <li className="tree-loading" style={{ paddingLeft: 22 + depth * 14 }}>
              (empty)
            </li>
          )}
        </ul>
      )}
    </li>
  );
}

export function Explorer() {
  const root = useApp((s) => s.tree['']);
  const { loadDir, createEntry } = useApp.getState();

  return (
    <div className="panel explorer">
      <div className="panel-header">
        <span>Explorer</span>
        <span className="spacer" />
        <button
          type="button"
          className="icon"
          title="New file"
          onClick={async () => {
            const n = await askText('New file', '', 'Create');
            if (n) await createEntry(n, 'file');
          }}
        >
          ＋
        </button>
        <button
          type="button"
          className="icon"
          title="Refresh"
          onClick={() => {
            const { tree } = useApp.getState();
            for (const d of Object.keys(tree)) void loadDir(d);
          }}
        >
          ⟳
        </button>
      </div>
      <ul className="tree" role="tree" onKeyDown={() => undefined}>
        {root?.map((e) => (
          <Node key={e.path} path={e.path} name={e.name} kind={e.kind} depth={0} />
        ))}
        {root?.length === 0 && <li className="tree-loading">This folder is empty.</li>}
      </ul>
    </div>
  );
}
