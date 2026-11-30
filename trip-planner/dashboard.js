/* LezzGo dashboard — a placeholder until accounts exist.
   Shows the trip saved in this browser as the one planned trip, plus sample past trips. */
(function () {
  "use strict";

  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (k) {
      if (k === "text") n.textContent = attrs[k];
      else if (k === "class") n.className = attrs[k];
      else n.setAttribute(k, attrs[k]);
    });
    (kids || []).forEach(function (c) {
      if (c != null) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return n;
  }
  function parseISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function fmt(d) {
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }
  function km(a, b) {
    var R = 6371;
    var r = Math.PI / 180;
    var h = Math.pow(Math.sin(((b.lat - a.lat) * r) / 2), 2) + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.pow(Math.sin(((b.lon - a.lon) * r) / 2), 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  var saved = null;
  try {
    saved = JSON.parse(localStorage.getItem("tripPlanner.v1"));
  } catch (e) {}

  var STEP = { stops: "Picking stops", check: "Route checked", logistics: "Sorting logistics" };

  function card(t) {
    var meta = el("p", { class: "dash-trip__meta", text: t.meta });
    var kids = [
      el("div", { class: "dash-trip__top" }, [el("span", { class: "dash-tag" + (t.sample ? " dash-tag--sample" : ""), text: t.tag }), el("span", { class: "dash-trip__when", text: t.when })]),
      el("h3", { text: t.title }),
      meta,
    ];
    if (t.href) kids.push(el("a", { class: "link-btn dash-trip__open", href: t.href, text: "Open trip →" }));
    return el("li", { class: "dash-trip" + (t.sample ? " dash-trip--sample" : "") }, kids);
  }

  var planned = document.getElementById("planned");
  var trips = 0;
  var miles = 0;
  var nights = 0;
  if (saved && saved.start && saved.stops && saved.stops.length) {
    var start = parseISO(saved.startDate) || new Date();
    var end = new Date(start);
    end.setDate(end.getDate() + (saved.days || 1) - 1);
    var names = saved.stops.map(function (s) {
      return s.name;
    });
    var title = saved.start.name + " → " + names[0] + (names.length > 1 ? " +" + (names.length - 1) : "");
    // Straight-line miles until the trip is opened and routed; good enough for a summary tile.
    var pts = [saved.start].concat(saved.stops);
    if (saved.roundTrip) pts.push(saved.start);
    var d = 0;
    for (var i = 1; i < pts.length; i++) d += km(pts[i - 1], pts[i]);
    miles += (d / 1.609344) * 1.25;
    nights += Math.max(0, (saved.days || 1) - 1);
    trips++;
    planned.appendChild(
      card({
        tag: STEP[saved.view] || "Planning",
        when: fmt(start) + (saved.days > 1 ? " – " + fmt(end) : ""),
        title: title,
        meta: saved.stops.length + " stop" + (saved.stops.length === 1 ? "" : "s") + " · " + (saved.days || 1) + " day" + (saved.days === 1 ? "" : "s") + (saved.roundTrip ? " · round trip" : ""),
        href: "index.html",
      })
    );
  } else {
    planned.appendChild(
      el("li", { class: "dash-empty" }, ["No trips yet. ", el("a", { href: "index.html", text: "Plan your first one →" })])
    );
  }

  var SAMPLES = [
    { title: "Olympic Peninsula Loop", when: "Dec 2025", meta: "Sequim · Cape Flattery · Forks · Hoh Rain Forest · 5 days · 665 mi" },
    { title: "Oregon Coast Weekend", when: "Aug 2025", meta: "Astoria · Cannon Beach · Tillamook · 3 days · 410 mi" },
    { title: "North Cascades Day", when: "Jun 2025", meta: "Diablo Lake · Washington Pass · 1 day · 260 mi" },
  ];
  var past = document.getElementById("past");
  SAMPLES.forEach(function (s) {
    past.appendChild(card({ tag: "Sample", sample: true, when: s.when, title: s.title, meta: s.meta }));
  });

  document.getElementById("stat-trips").textContent = trips;
  document.getElementById("stat-miles").textContent = Math.round(miles).toLocaleString();
  document.getElementById("stat-nights").textContent = nights;
})();
