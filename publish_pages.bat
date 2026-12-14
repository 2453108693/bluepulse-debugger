@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在将 static/ 发布到 GitHub Pages (gh-pages 分支)...
git push origin main
git subtree push --prefix=static origin gh-pages
echo 完成！请在仓库 Settings -> Pages 选择 Branch: gh-pages / (root)。
