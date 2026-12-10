import { SessionRail } from "./components/SessionRail";

/** 三栏工作台外壳：左栏工作区 / 中栏对话舞台 / 右栏 Kernel Inspector。 */
export default function App() {
  return (
    <div className="grid h-full grid-cols-[248px_minmax(0,1fr)_360px] bg-canvas text-ink">
      <SessionRail />

      <main className="flex h-full min-w-0 flex-col">
        <div className="border-b border-line px-5 py-3 text-[13px] text-ink-faint">
          对话舞台（下一部分接线）
        </div>
      </main>

      <aside className="flex h-full flex-col border-l border-line bg-canvas">
        <div className="border-b border-line px-4 py-3 text-[13px] font-medium text-ink">
          Kernel Inspector
        </div>
        <div className="p-4 text-xs text-ink-faint">内核透视面板（下一部分接线）</div>
      </aside>
    </div>
  );
}
