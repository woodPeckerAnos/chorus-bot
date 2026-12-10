import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

// 占位入口：三栏工作台在后续步骤实现。
function App() {
  return <div>chorus-bot web</div>;
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
