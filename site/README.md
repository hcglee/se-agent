# 官网（静态站，零构建）

`site/` 是 se-agent 官网与教程文档，纯静态 HTML/CSS/JS，无任何构建步骤。

## 本地预览

```bash
cd site && python3 -m http.server 4173
# 浏览器打开 http://localhost:4173
```

## 托管到 GitHub Pages

1. 把仓库推到 GitHub（默认分支 main）。
2. 仓库 Settings → Pages → Source 选择 **GitHub Actions**。
3. 完成——`.github/workflows/pages.yml` 会在每次 push 到 main 时自动部署 `site/`。
4. 访问 `https://<用户名>.github.io/<仓库名>/`。

注意：页面里的 GitHub 链接已指向实际仓库 `https://github.com/hcglee/se-agent`，
换仓库时全局替换（index.html / docs.html 内多处）。
