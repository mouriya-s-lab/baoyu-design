/** The cell menu a right-click or the Menu key opens inside a table. */
import { announce } from '@openartifactsai/editor-kit';
import { uiFormat } from '@openartifactsai/ui/language';
import { type ReactNode, useEffect } from 'react';
import { focusTextIfLost } from '../editor/focus-keys.ts';
import { useEditor } from '../editor/format.ts';
import { AnchoredMenu } from './AnchoredMenu.tsx';
import { CellMenuItems } from './CellMenu.tsx';
import { closeContextMenu, useTableMenu } from './store.ts';
import { resolveRef } from './table-menu.ts';

export function CellContextMenu(): ReactNode {
  const view = useEditor(hold => hold.view);
  const context = useTableMenu(state => state.context);
  useEffect(() => {
    if (!view || !context) return;
    const target = resolveRef(view.state, context.ref);
    if (target) announce(uiFormat`Menu opened, row ${target.row + 1}, column ${target.col + 1}`);
  }, [view, context]);
  if (!view || !context) return null;
  return (
    <AnchoredMenu
      key={`${context.left}:${context.top}`}
      left={context.left}
      top={context.top}
      open
      onClose={() => {
        closeContextMenu();
        focusTextIfLost(view);
      }}
    >
      <CellMenuItems view={view} cell={context.ref} />
    </AnchoredMenu>
  );
}
