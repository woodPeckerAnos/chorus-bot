import { ChatStage } from "./components/ChatStage";
import { Inspector } from "./components/Inspector";
import { SessionRail } from "./components/SessionRail";

/** Dev Studio 外壳：左栏工作区 264px / 中栏对话舞台（自适应）/ 右栏 Inspector 420px。 */
export default function App() {
  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      <SessionRail />
      <ChatStage />
      <Inspector />
    </div>
  );
}
