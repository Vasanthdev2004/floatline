// The theme's storage key, the page colour of each theme, and the script that sets the theme before
// the first paint. This file has no "use client": the layouts are server components and need the
// script as a plain string.

export const THEME_KEY = "floatline-theme";
export const THEME_PAGE = { dark: "#0b0e11", light: "#f6f5f1" } as const;

/** Runs in <head> before anything is drawn. Dark unless this browser stored "light". */
export const THEME_SCRIPT = `(function(){try{var l=localStorage.getItem(${JSON.stringify(THEME_KEY)})==="light";document.documentElement.setAttribute("data-theme",l?"light":"dark");if(l){var m=document.querySelector('meta[name="theme-color"]');if(m)m.setAttribute("content",${JSON.stringify(THEME_PAGE.light)})}}catch(e){document.documentElement.setAttribute("data-theme","dark")}})()`;
