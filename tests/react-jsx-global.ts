/** 测试环境：组件库按 classic JSX 编译，SSR/组件测试前把 React 挂到全局 */
import React from "react";
(globalThis as unknown as { React: typeof React }).React = React;
