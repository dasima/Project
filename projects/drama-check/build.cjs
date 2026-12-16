const fs = require('node:fs');
const path = require('node:path');
const read = name => fs.readFileSync(path.join(__dirname,name),'utf8');
const svg = name => 'data:image/svg+xml;base64,' + Buffer.from(read(name)).toString('base64');
const html = read('shell.html')
  .replace('<!-- app-style -->', () => '<style>\n'+read('style.css')+'\n</style>')
  .replaceAll('logo.svg', svg('logo.svg'))
  .replace('hero.svg', svg('hero.svg'))
  .replace('<!-- app-script -->', () => ['records.js','matcher.js','workflow.js','app.js'].map(file =>
    '<script>\n'+read(file).replace(/<\/script/gi,'<\\/script')+'\n</script>').join('\n'));
fs.writeFileSync(path.join(__dirname,'index.html'),html);
console.log('已构建单文件应用 index.html');
