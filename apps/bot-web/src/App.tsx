import { useState } from "react";
import { ChatStage } from "./components/ChatStage";
import { Inspector } from "./components/Inspector";
import { SessionRail } from "./components/SessionRail";

/** Dev Studio 外壳：左栏工作区 264px / 中栏对话舞台（自适应）/ 右栏 Inspector 420px。 */
export default function App() {
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorExpanded, setInspectorExpanded] = useState(false);
  const standalone = new URLSearchParams(window.location.search).get("view") === "inspector";

  if (standalone) {
    return (
      <div className="flex h-screen overflow-hidden bg-canvas text-ink">
        <Inspector
          standalone
          expanded={false}
          onToggleExpand={() => undefined}
          onClose={() => window.close()}
        />
      </div>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden bg-canvas text-ink">
      <SessionRail />
      <ChatStage
        inspectorOpen={inspectorOpen}
        onOpenInspector={() => setInspectorOpen(true)}
      />
      {inspectorOpen && (
        <Inspector
          standalone={false}
          expanded={inspectorExpanded}
          onToggleExpand={() => setInspectorExpanded((value) => !value)}
          onClose={() => setInspectorOpen(false)}
        />
      )}
    </div>
  );
}
