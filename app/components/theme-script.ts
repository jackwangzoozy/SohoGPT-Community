/** 服务端/客户端都能用的常量（不能放进 "use client" 文件，否则服务端拿到的是引用而不是字符串） */
export const THEME_KEY = "sohobot-theme";

/** 在 <head> 里同步执行，首帧之前就加上 .dark，避免白屏闪烁（写成字符串内联，不依赖打包） */
export const THEME_INIT_SCRIPT = `try{localStorage.removeItem("${THEME_KEY}");if(matchMedia("(prefers-color-scheme: dark)").matches)document.documentElement.classList.add("dark")}catch(e){}`;
