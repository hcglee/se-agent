/* se-agent 官网脚本：复制按钮 / 入场动画 / 文档页 scrollspy */

/* ---------- 复制按钮（首页深色代码窗 + 文档页代码块通用） ---------- */
document.querySelectorAll(".copy").forEach((btn) => {
  btn.addEventListener("click", () => {
    const container = btn.closest(".codeblock, .lite-code, .code-win");
    const pre = container?.querySelector("pre");
    if (!pre) return;
    navigator.clipboard?.writeText(pre.innerText).then(() => {
      const old = btn.textContent;
      btn.textContent = "已复制 ✓";
      setTimeout(() => (btn.textContent = old), 1400);
    });
  });
});

/* ---------- 入场动画 ---------- */
const io = new IntersectionObserver(
  (es) => es.forEach((e) => e.isIntersecting && e.target.classList.add("in")),
  { threshold: 0.1 }
);
document.querySelectorAll(".reveal").forEach((el) => io.observe(el));

/* ---------- 文档页 scrollspy ---------- */
(function () {
  const links = [...document.querySelectorAll(".doc-side a.ch")];
  if (!links.length) return;
  const chapters = links
    .map((a) => document.querySelector(a.getAttribute("href")))
    .filter(Boolean);
  const spy = new IntersectionObserver(
    (es) => {
      es.forEach((e) => {
        if (!e.isIntersecting) return;
        links.forEach((l) =>
          l.classList.toggle("active", l.getAttribute("href") === "#" + e.target.id)
        );
      });
    },
    { rootMargin: "-15% 0px -65% 0px" }
  );
  chapters.forEach((c) => spy.observe(c));
})();
