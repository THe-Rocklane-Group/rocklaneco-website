"""Quick checks for the generated site. Run after build:  python tools/check_site.py

1. Every class used by portal/*.html, js/*.js and portal/*.js is defined in css/style.css
   (or in a page's inline <style>).
2. Every class used in any generated page is defined (warns only; utility hooks are allowed).
3. Each page has exactly one <h1>; no banned words; every /images /css /js reference resolves.
4. GA4: one tag on every real page, including the customer portal; none on instant redirects.
   Portal pages must sanitize page_location and page_title, and their CSP must allow the tag.
"""
import base64, glob, hashlib, os, re, sys

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
os.chdir(ROOT)

css = open("css/style.css", encoding="utf-8").read()
css_nocomment = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
defined = set(re.findall(r"\.(-?[_a-zA-Z][\w-]*)", re.sub(r"url\([^)]*\)", "", css_nocomment)))

# Classes JS adds or that only matter as JS hooks / state (no style needed).
HOOKS = {"open", "in", "js-reveal", "scrolled", "menu-open", "reveal", "auth-form", "btn-signout",
         "job-only", "view", "i", "u", "b", "who", "c1", "c2", "c3", "c4"}


def classes_in_html(text):
    out = set()
    for m in re.finditer(r'class="([^"]*)"', text):
        val = re.sub(r"\$\{[^}]*\}", " ", m.group(1))
        out.update(c for c in val.split() if re.match(r"^[_a-zA-Z][\w-]*$", c))
    return out


def classes_in_js(text):
    out = classes_in_html(text)
    for m in re.finditer(r'class(?:Name)?\s*=\s*["\']([^"\']+)["\']', text):
        out.update(m.group(1).split())
    out = {c for c in out if re.match(r"^[_a-zA-Z][\w-]*\w$", c)}
    for m in re.finditer(r"classList\.(?:add|remove|toggle|contains)\(\s*['\"]([\w-]+)", text):
        out.add(m.group(1))
    for m in re.finditer(r"querySelector(?:All)?\(\s*['\"]([^'\"]+)", text):
        out.update(re.findall(r"\.([_a-zA-Z][\w-]*)", m.group(1)))
    for m in re.finditer(r'\$\$?\(\s*["\']([^"\']+)', text):
        out.update(re.findall(r"\.([_a-zA-Z][\w-]*)", m.group(1)))
    for m in re.finditer(r'"notice notice-" \+ kind', text):
        out.update({"notice"})
    if "status-${" in text:
        out.update({"status-complete", "status-in_progress", "status-scheduled", "status-on_hold"})
    for m in re.finditer(r'notice-(ok|error|info)', text):
        out.add("notice-" + m.group(1))
    return out


fail = []
critical = set()
for f in glob.glob("portal/*.html"):
    critical |= classes_in_html(open(f, encoding="utf-8").read())
for f in glob.glob("js/*.js") + glob.glob("portal/*.js"):
    critical |= classes_in_js(open(f, encoding="utf-8").read())
missing = sorted(c for c in critical - defined - HOOKS)
if missing:
    fail.append("classes used by portal/estimate/site scripts but not in style.css: " + ", ".join(missing))

pages = [f for f in glob.glob("*.html") + glob.glob("portal/*.html")
         if 'http-equiv="refresh"' not in open(f, encoding="utf-8").read()]
warn = set()
BANNED = re.compile(r"\b(cheap|discount|deal|unbeatable|best-in-class|family-owned)\b", re.I)
for f in pages:
    t = open(f, encoding="utf-8").read()
    page_css = " ".join(re.findall(r"<style>(.*?)</style>", t, re.S))
    page_defined = defined | set(re.findall(r"\.(-?[_a-zA-Z][\w-]*)", page_css))
    for c in classes_in_html(t) - page_defined - HOOKS:
        warn.add(f"{f}: .{c}")
    h1 = len(re.findall(r"<h1[\s>]", t))
    if h1 != 1:
        fail.append(f"{f}: {h1} <h1> elements")
    visible = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", t, flags=re.S)
    visible = re.sub(r"<[^>]+>", " ", visible)
    # GAF's own disclosure text contains "discounts"; it is required verbatim.
    visible = visible.replace("discounts on marketing tools from GAF", "")
    for m in BANNED.finditer(visible):
        fail.append(f"{f}: banned word '{m.group(0)}'")
    for ref in re.findall(r'(?:src|href|srcset|imagesrcset)="([^"]+)"', t):
        for part in ref.split(","):
            u = part.strip().split(" ")[0]
            if re.match(r"^/(images|css|js|portal)/", u):
                if not os.path.exists(u.lstrip("/").split("#")[0].split("?")[0]):
                    fail.append(f"{f}: missing file {u}")
    if "fn-ref" in t and 'id="fn-1"' not in t:
        fail.append(f"{f}: footnote marker without footnote")

# GA4: one tag on every real page, including /portal and /portal/staff. None on instant redirects.
GA_ID = "G-DRVFEMV3E4"
GA_SRC = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID
GA_DISCLOSURE = (
    "The website, including the customer portal, uses Google Analytics, which sets cookies "
    "to help us understand site traffic and measure inquiries. We do not send your name, "
    "contact details, or account information to Google Analytics. It sets no other cookies."
)
PORTAL_TITLES = ("Customer Portal", "Staff Portal")
# The portal snippet must not read the live URL or the document title.
# user_id in the snippet is a collect-parameter name the scrubber deletes.
PORTAL_GA_BANNED = ("location.href", "location.search", "location.hash", "document.title")


def _csp_directive(policy, name):
    for part in policy.split(";"):
        part = part.strip()
        if part.startswith(name + " ") or part == name:
            return part
    return ""


for f in sorted(glob.glob("*.html") + glob.glob("portal/*.html")):
    t = open(f, encoding="utf-8").read()
    rel = f.replace("\\", "/")
    redirect = 'http-equiv="refresh"' in t
    portal = rel.startswith("portal/")
    n = t.count(GA_SRC)
    configs = t.count("gtag('config', '%s'" % GA_ID)
    if redirect:
        if n or "googletagmanager.com" in t or GA_ID in t:
            fail.append(f"{rel}: analytics tag on a redirect page")
        continue
    if n != 1 or configs != 1:
        fail.append(f"{rel}: expected one GA4 tag, found {n} loader(s) and {configs} config(s)")
    if portal:
        blocks = re.findall(r"<script>(.*?)</script>", t, re.S)
        inline = next((b for b in blocks if "gtag('config'" in b), "")
        if not inline:
            fail.append(f"{rel}: portal analytics inline script missing")
            continue
        if "location.origin + location.pathname" not in inline:
            fail.append(f"{rel}: page_location is not origin + pathname")
        if "send_page_view: false" not in inline or inline.count("gtag('event', 'page_view'") != 1:
            fail.append(f"{rel}: portal must send one sanitized page_view and disable the automatic one")
        for title in PORTAL_TITLES:
            if title not in inline:
                fail.append(f"{rel}: page_title missing generic '{title}'")
        if "page_referrer" not in inline or "referrerUrl.origin + referrerUrl.pathname" not in inline:
            fail.append(f"{rel}: page_referrer is not reduced to origin + pathname")
        if "sendBeacon" not in inline or "google-analytics" not in inline or "lastPageView" not in inline:
            fail.append(f"{rel}: portal collect URLs are not rewritten before they are sent")
        if "scrubBody" not in inline or r"split(/\r\n|\n|\r/)" not in inline or "instanceof Request" not in inline:
            fail.append(f"{rel}: fetch and beacon bodies are not scrubbed per event line")
        if "form_start" not in inline or "form_submit" not in inline:
            fail.append(f"{rel}: portal does not drop automatic form events")
        if re.search(r"gtag\(\s*['\"]event['\"][\s\S]{0,80}user_id", inline):
            fail.append(f"{rel}: portal analytics event sets user_id")
        for bad in PORTAL_GA_BANNED:
            if bad in inline:
                fail.append(f"{rel}: portal analytics script contains '{bad}'")
        if "pushState" in inline or "hashchange" in inline:
            fail.append(f"{rel}: portal analytics must not track hash or history changes")
        csp_m = re.search(r'<meta http-equiv="Content-Security-Policy" content="([^"]+)"', t)
        if not csp_m:
            fail.append(f"{rel}: portal page has no Content-Security-Policy")
            continue
        policy = csp_m.group(1)
        script_src = _csp_directive(policy, "script-src")
        connect_src = _csp_directive(policy, "connect-src")
        img_src = _csp_directive(policy, "img-src")
        digest = "sha256-" + base64.b64encode(hashlib.sha256(inline.encode("utf-8")).digest()).decode("ascii")
        if digest not in script_src:
            fail.append(f"{rel}: CSP script hash does not match the analytics snippet")
        if "https://www.googletagmanager.com" not in script_src or "unsafe-inline" in script_src:
            fail.append(f"{rel}: script-src must allow the Google tag by host and hash, not unsafe-inline")
        if "https://*.google-analytics.com" not in connect_src or "https://www.googletagmanager.com" not in connect_src:
            fail.append(f"{rel}: connect-src does not allow the analytics collect host")
        if "google-analytics" in img_src or "googletagmanager" in img_src:
            fail.append(f"{rel}: img-src must not allow an analytics image pixel")
        # The tag is after the policy, so the policy applies to it.
        if t.find("Content-Security-Policy") > t.find(GA_SRC):
            fail.append(f"{rel}: Google tag is before the Content-Security-Policy")
    else:
        if "gtag('config', '%s');" % GA_ID not in t:
            fail.append(f"{rel}: public page should keep the standard GA4 config")
        if "send_page_view" in t:
            fail.append(f"{rel}: public page analytics was switched to the portal snippet")

priv = open("privacy-policy.html", encoding="utf-8").read()
if GA_DISCLOSURE not in priv:
    fail.append("privacy-policy.html: missing Google Analytics disclosure")
if "The public website uses Google Analytics" in priv:
    fail.append("privacy-policy.html: still says only the public website uses Google Analytics")
if "your browser stores a sign-in token so you stay signed in" not in priv:
    fail.append("privacy-policy.html: portal sign-in token sentence was removed")
priv_src = open("tools/pages/privacy.py", encoding="utf-8").read()
if GA_DISCLOSURE not in priv_src:
    fail.append("tools/pages/privacy.py: disclosure does not match the published sentence")

sitejs = open("js/site.js", encoding="utf-8").read()
if "phone_click" not in sitejs or "link_url" not in sitejs or "typeof gtag" not in sitejs:
    fail.append("js/site.js: phone_click tracking missing or unguarded")
if "path !== '/portal'" in sitejs or "indexOf('/portal/')" in sitejs:
    fail.append("js/site.js: phone_click still skips portal pages")
if sitejs.count("gtag('event', 'phone_click', { link_url: a.href || href })") != 1:
    fail.append("js/site.js: phone_click must send link_url only")

est = open("js/estimate.js", encoding="utf-8").read()
if est.count('gtag("event", "generate_lead")') != 1 or "typeof gtag" not in est:
    fail.append("js/estimate.js: generate_lead missing, duplicated, or unguarded")
ok_at = est.find("if (!out.ok)")
ev_at = est.find('gtag("event", "generate_lead")')
catch_at = est.find("} catch (e) {")
if ok_at < 0 or ev_at < ok_at or catch_at < ev_at:
    fail.append("js/estimate.js: generate_lead must run only after out.ok, before the error catch")

for w in sorted(warn):
    print("warn  undefined class", w)
for x in fail:
    print("FAIL ", x)
print("checked", len(pages), "pages;", len(critical), "script/portal classes;", "OK" if not fail else f"{len(fail)} failures")
sys.exit(1 if fail else 0)
