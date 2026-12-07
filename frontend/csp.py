"""Build del front: calcula el hash SHA-256 del unico <script> inline de index.html y lo
inyecta en la CSP de nginx.conf.tpl -> default.conf. Si index.html cambia, el hash se
recalcula solo en cada build. Falla el build si hay mas de un <script> o si es externo."""
import base64
import hashlib
import re

html = open("index.html", encoding="utf-8").read()
assert len(re.findall(r"<script\b", html)) == 1, "index.html debe tener exactamente un <script>"
m = re.search(r"<script>(.*?)</script>", html, re.S)
assert m, "el <script> debe ser inline y sin atributos"
# el parser HTML normaliza saltos de linea a LF antes de que el navegador calcule el hash
text = m.group(1).replace("\r\n", "\n").replace("\r", "\n")
digest = base64.b64encode(hashlib.sha256(text.encode("utf-8")).digest()).decode()

tpl = open("nginx.conf.tpl", encoding="utf-8").read()
assert "__SCRIPT_HASH__" in tpl
open("default.conf", "w", encoding="utf-8").write(tpl.replace("__SCRIPT_HASH__", digest))
print("CSP script hash:", digest)
