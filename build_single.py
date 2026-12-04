# Builds play-1.html: one self-contained file (CSS, JS modules and icon inlined).
import re, base64
d = lambda p: open(p, encoding='utf-8').read()
html, css, app = d('index.html'), d('style.css'), d('app.js')

# Each local module (store.js, region.js) becomes `const <name> = (() => { ...; return { exports }; })();`
for mod in ('store', 'region'):
    src = d(mod + '.js')
    names = re.findall(r'^export (?:async function|function|const) (\w+)', src, re.M)
    body = re.sub(r'^export ', '', src, flags=re.M)
    iife = 'const %s = (() => {\n%s\nreturn { %s };\n})();\n' % (mod, body, ', '.join(names))
    line = "import * as %s from './%s.js';\n" % (mod, mod)
    assert line in app, line
    app = app.replace(line, iife)

icon = 'data:image/svg+xml;base64,' + base64.b64encode(open('icon.svg', 'rb').read()).decode()
html = html.replace('<link rel="manifest" href="manifest.webmanifest">\n  ', '')
html = html.replace('<link rel="icon" href="icon.svg" type="image/svg+xml">', f'<link rel="icon" href="{icon}" type="image/svg+xml">')
html = html.replace('<link rel="apple-touch-icon" href="icon.svg">', f'<link rel="apple-touch-icon" href="{icon}">')
html = html.replace('src="icon.svg"', f'src="{icon}"')
html = html.replace('<link rel="stylesheet" href="style.css">', '<style>\n' + css + '\n</style>')
html = html.replace('<script type="module" src="app.js"></script>', '<script type="module">\n' + app.replace('</script', '<\\/script') + '\n</script>')
open('play-1.html', 'w', encoding='utf-8').write(html)
print(len(html))
