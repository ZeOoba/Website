// Consent banner and contact-click counts for /3d-tours/. Same storage keys and Consent Mode v2 update as
// script.js, which is not loaded here because its in-page anchor handler cannot parse the tour's #/suite links.
(function () {
  var get = function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set = function (k) { try { localStorage.setItem(k, "true"); } catch (e) {} },
    banner = document.getElementById("cookieBanner"),
    // the notice sits in the page above the picture, so nothing is covered; the picture gives up the same height
    room = function () { document.documentElement.style.setProperty("--ck", (banner ? banner.offsetHeight : 0) + "px"); };
  if (banner && !get("oxford-cookies-accepted") && !get("oxford-cookies-declined")) {
    banner.style.display = "";
    room();
    window.addEventListener("resize", room);
    document.getElementById("cookieAccept").addEventListener("click", function () {
      set("oxford-cookies-accepted");
      if (window.gtag) window.gtag("consent", "update", { analytics_storage: "granted" });
      banner.style.display = "none";
      room();
    });
    document.getElementById("cookieDecline").addEventListener("click", function () {
      set("oxford-cookies-declined");
      banner.style.display = "none";
      room();
    });
  }
  document.addEventListener("click", function (e) {
    var a = e.target.closest && e.target.closest("a[href]"), h = a ? a.getAttribute("href") : "";
    if (!window.gtag) return;
    if (/^(tel|sms):/i.test(h)) window.gtag("event", "phone_click", { event_category: "contact", event_label: h.slice(4).split("?")[0], link_location: "3d_tours" });
    else if (/^mailto:/i.test(h)) window.gtag("event", "email_click", { event_category: "contact", event_label: "3d_tours", link_location: "3d_tours" });
  });
})();
// Lead source for the contact form: the same first-touch record, storage key and rules as script.js (utm_* tags and the
// referring hostname only; sessionStorage, no cookie). Keep the two in step.
(function () {
  var KEY = "ora_lead_source", UTM = ["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"], s = null;
  try { s = JSON.parse(sessionStorage.getItem(KEY) || "null"); } catch (e) {}
  if (!s || typeof s.landing !== "string") {
    var tags = [], ref = "";
    try {
      var q = new URLSearchParams(location.search);
      UTM.forEach(function (k) { var v = q.get(k); if (v) tags.push(k + "=" + encodeURIComponent(v.slice(0, 80))); });
    } catch (e) {}
    try { var h = document.referrer ? new URL(document.referrer).hostname : ""; if (h && h !== location.hostname) ref = h; } catch (e) {}
    s = { landing: (location.pathname + (tags.length ? "?" + tags.join("&") : "")).slice(0, 300), referrer: ref.slice(0, 120) };
    try { sessionStorage.setItem(KEY, JSON.stringify(s)); } catch (e) {}
  }
  window.ORA_LEAD_SOURCE = function () { return { landing: s.landing, referrer: s.referrer || "(none)" }; };
})();
