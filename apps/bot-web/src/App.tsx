import { ChatStage } from "./components/ChatStage";
import { Inspector } from "./components/Inspector";
import { SessionRail } from "./components/SessionRail";

/** 三栏工作台外壳：左栏工作区 / 中栏对话舞台 / 右栏 Kernel Inspector。 */
export default function App() {
  return (
    <div className="grid h-full grid-cols-[248px_minmax(0,1fr)_360px] bg-canvas text-ink">
      <SessionRail />
      <ChatStage />
      <Inspector />
    </div>
  );
}
