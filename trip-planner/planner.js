/* LezzGo trip planner — UI: trip dates, start, stops, route check, logistics.
   No backend. Map: Leaflet + OpenStreetMap/Esri tiles. Search + reverse geocode: Photon.
   "Near here": Photon reverse search filtered to sightseeing tags. Trip state is saved to localStorage. */
(function () {
  "use strict";

  var STORAGE_KEY = "tripPlanner.v1";
  var PHOTON = "https://photon.komoot.io";
  // A stop's "dur" is "auto" (suggested from the place type), a number of minutes, or nights ("n1", "n2").
  var TIME_OPTIONS = [
    ["15", "15 min"],
    ["30", "30 min"],
    ["60", "1 hr"],
    ["90", "1.5 hr"],
    ["120", "2 hr"],
    ["180", "3 hr"],
    ["240", "Half day"],
    ["480", "Full day"],
    ["n1", "Stay 1 night"],
    ["n2", "Stay 2 nights"],
  ];
  var KM_PER_MI = 1.609344;

  // Sets the derived minutes/nights the scheduler reads from the stop's chosen duration.
  function applyDur(s) {
    if (s.dur === "n1" || s.dur === "n2") {
      s.nights = s.dur === "n1" ? 1 : 2;
      s.minutes = 0;
    } else if (s.dur === "auto") {
      s.nights = 0;
      s.minutes = TripCore.suggestedMinutes(s.type);
    } else {
      s.nights = 0;
      s.minutes = parseInt(s.dur, 10) || 60;
    }
    return s;
  }

  /* ---------------------------------------------------------------- state */
  var state = load() || {
    startDate: nextSaturday(),
    days: 3,
    start: null,
    roundTrip: true,
    stops: [],
  };

  function load() {
    try {
      var raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || !Array.isArray(s.stops)) return null;
      s.stops.forEach(function (st) {
        // Trips saved before "Suggested" existed keep the time that was picked.
        if (st.dur == null) st.dur = String(st.minutes || 60);
        applyDur(st);
      });
      return s;
    } catch (e) {
      return null;
    }
  }
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) {
      /* storage unavailable; the page still works for this visit */
    }
  }

  /* -------------------------------------------------------------- helpers */
  function $(id) {
    return document.getElementById(id);
  }
  function el(tag, attrs, kids) {
    var n = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === "text") n.textContent = attrs[k];
        else if (k === "class") n.className = attrs[k];
        else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), attrs[k]);
        else n.setAttribute(k, attrs[k]);
      });
    }
    (kids || []).forEach(function (c) {
      if (c != null) n.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return n;
  }
  function uid() {
    return Math.random().toString(36).slice(2, 10);
  }
  function pad(n) {
    return (n < 10 ? "0" : "") + n;
  }
  function isoDate(d) {
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }
  function parseISO(s) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
    return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
  }
  function nextSaturday() {
    var d = new Date();
    d.setDate(d.getDate() + ((6 - d.getDay() + 7) % 7 || 7));
    return isoDate(d);
  }
  function fmtDate(d) {
    return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }
  function fmtMinutes(m) {
    if (m < 60) return m + " min";
    var h = Math.floor(m / 60);
    var r = m % 60;
    return h + " hr" + (r ? " " + r + " min" : "");
  }
  function haversineKm(a, b) {
    var R = 6371;
    var dLat = ((b.lat - a.lat) * Math.PI) / 180;
    var dLon = ((b.lon - a.lon) * Math.PI) / 180;
    var la1 = (a.lat * Math.PI) / 180;
    var la2 = (b.lat * Math.PI) / 180;
    var h = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(la1) * Math.cos(la2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function debounce(fn, ms) {
    var t;
    return function () {
      var args = arguments;
      clearTimeout(t);
      t = setTimeout(function () {
        fn.apply(null, args);
      }, ms);
    };
  }
  var toastTimer;
  function toast(msg) {
    var t = $("toast");
    t.textContent = msg;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      t.hidden = true;
    }, 2600);
  }

  /* Turn a Photon feature into {name, sub, kind, lat, lon, osm}. */
  function fromPhoton(f) {
    var p = f.properties || {};
    var c = f.geometry && f.geometry.coordinates;
    var street = [p.housenumber, p.street].filter(Boolean).join(" ");
    var name = p.name || street || p.city || p.county || p.state || "Unnamed place";
    var place = p.city && p.city !== name ? p.city : null;
    var sub = [place, p.state, p.country === "United States" ? null : p.country]
      .filter(Boolean)
      .filter(function (v, i, arr) {
        return arr.indexOf(v) === i && v !== name;
      })
      .join(", ");
    var kind = p.osm_value && p.osm_value !== "yes" ? String(p.osm_value).replace(/_/g, " ") : "";
    return {
      name: name,
      sub: sub,
      kind: kind,
      type: placeType(p),
      lat: c ? c[1] : 0,
      lon: c ? c[0] : 0,
      osm: p.osm_type && p.osm_id ? p.osm_type + p.osm_id : null,
    };
  }
  // OpenStreetMap type used for the suggested visit time ("city", "waterfall", ...).
  function placeType(p) {
    if (p.osm_key === "boundary" && p.osm_value === "administrative") return "city";
    return p.osm_value && p.osm_value !== "yes" ? String(p.osm_value) : "";
  }

  /* ------------------------------------------------------------------ map */
  var map = L.map("map", { zoomControl: true, worldCopyJump: true }).setView([39.5, -98.35], 4);

  var layers = {
    // OpenStreetMap's own tiles: free, no key. Dark mode darkens them with a CSS filter.
    map: L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
      maxZoom: 19,
      className: "tiles-osm",
    }),
    sat: L.layerGroup([
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
        attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
        maxZoom: 19,
      }),
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", {
        maxZoom: 19,
      }),
    ]),
  };
  var layerMode = "map";
  var activeLayer = null;

  function applyLayer() {
    var next = layerMode === "sat" ? layers.sat : layers.map;
    if (next === activeLayer) return;
    if (activeLayer) map.removeLayer(activeLayer);
    next.addTo(map);
    activeLayer = next;
  }
  applyLayer();
  new MutationObserver(function () {
    applyLayer();
    if (typeof drawMap === "function") drawMap();
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });

  document.querySelectorAll(".layer-toggle button").forEach(function (b) {
    b.addEventListener("click", function () {
      layerMode = b.dataset.layer;
      document.querySelectorAll(".layer-toggle button").forEach(function (o) {
        var on = o === b;
        o.classList.toggle("is-on", on);
        o.setAttribute("aria-pressed", on ? "true" : "false");
      });
      applyLayer();
    });
  });

  var markerLayer = L.layerGroup().addTo(map);
  var lineLayer = L.layerGroup().addTo(map);
  var nearLayer = L.layerGroup().addTo(map);

  function pinIcon(label, isStart, extra) {
    return L.divIcon({
      className: "map-pin",
      html: '<span class="pin' + (isStart ? " pin--start" : "") + (extra ? " " + extra : "") + '">' + label + "</span>",
      iconSize: [28, 28],
      iconAnchor: [14, 14],
      popupAnchor: [0, -14],
    });
  }

  function accentColor() {
    return getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#6d8bff";
  }

  function drawMap() {
    markerLayer.clearLayers();
    lineLayer.clearLayers();
    var pts = [];
    if (state.start) {
      // The start pin can be dragged to move the starting point.
      L.marker([state.start.lat, state.start.lon], { icon: pinIcon("S", true), keyboard: false, draggable: true, autoPan: true, zIndexOffset: 500 })
        .bindTooltip("Start: " + state.start.name + " · drag to move")
        .on("dragstart", function () {
          map.closePopup();
        })
        .on("dragend", function (e) {
          moveStart(e.target.getLatLng());
        })
        .addTo(markerLayer);
      pts.push([state.start.lat, state.start.lon]);
    }
    state.stops.forEach(function (s, i) {
      L.marker([s.lat, s.lon], { icon: pinIcon(String(i + 1)), keyboard: false })
        .bindTooltip(i + 1 + ". " + s.name)
        .addTo(markerLayer);
      pts.push([s.lat, s.lon]);
    });
    if (state.start && state.roundTrip && state.stops.length) pts.push([state.start.lat, state.start.lon]);

    // Step 2 with a fresh result: the real road route, one color per day.
    if ((state.view === "check" || state.view === "logistics") && check.result && check.result.key === tripKey() && check.result.plan) {
      drawRoute(check.result);
      drawLogiPins();
      return;
    }
    drawLogiPins();
    if (pts.length > 1) {
      L.polyline(pts, { color: accentColor(), weight: 3, opacity: 0.85, dashArray: "6 8" }).addTo(lineLayer);
    }
  }

  // Readable on both the light map, the darkened map and satellite imagery.
  var DAY_COLORS = ["#4c7cff", "#f08c4e", "#2fb380", "#c85bd6", "#e5b532", "#e05a6b", "#3cb7c9"];
  function dayColor(i) {
    return DAY_COLORS[i % DAY_COLORS.length];
  }
  var dayLines = [];
  var dayDashes = []; // ferry and flight legs: dashed straight lines, styled with their day
  var highlightDay = null;
  function styleDayLines() {
    dayLines.forEach(function (line, i) {
      if (!line) return;
      var dim = highlightDay != null && i !== highlightDay;
      line.setStyle({ opacity: dim ? 0.25 : 0.95, weight: highlightDay === i ? 7 : 5 });
    });
    dayDashes.forEach(function (lines, i) {
      (lines || []).forEach(function (line) {
        var dim = highlightDay != null && i !== highlightDay;
        line.setStyle({ opacity: dim ? 0.25 : 0.95, weight: highlightDay === i ? 5 : 3.5 });
      });
    });
    if (highlightDay != null && dayLines[highlightDay]) dayLines[highlightDay].bringToFront();
  }
  function drawRoute(res) {
    dayLines = [];
    dayDashes = [];
    var byDay = {};
    var geoms = res.geoms || res.legGeoms;
    geoms.forEach(function (coords, k) {
      var d = res.plan.legDay[k];
      if (d == null) return;
      var ll = coords.map(function (c) {
        return [c[1], c[0]];
      });
      var leg = res.modeLegs && res.modeLegs[k];
      if (leg && MODE[leg.mode].line) {
        var dash = L.polyline(ll, { color: dayColor(+d), weight: 3.5, opacity: 0.95, dashArray: "2 9", lineCap: "round" })
          .bindTooltip("Day " + (res.plan.days[+d].dayNum + 1) + " · " + MODE[leg.mode].label)
          .addTo(lineLayer);
        (dayDashes[+d] = dayDashes[+d] || []).push(dash);
        return;
      }
      (byDay[d] = byDay[d] || []).push(ll);
    });
    Object.keys(byDay).forEach(function (d) {
      var segs = byDay[d];
      L.polyline(segs, { color: "#0b0d12", weight: 8, opacity: 0.35, interactive: false }).addTo(lineLayer);
      var line = L.polyline(segs, { color: dayColor(+d), weight: 5, opacity: 0.95 })
        .bindTooltip("Day " + (res.plan.days[+d].dayNum + 1))
        .addTo(lineLayer);
      dayLines[+d] = line;
    });
    if (highlightDay != null && !dayLines[highlightDay] && !dayDashes[highlightDay]) highlightDay = null;
    styleDayLines();
  }

  // Everything drawn for one day: its road line plus any ferry or flight legs.
  function dayBounds(i) {
    var b = null;
    [dayLines[i]].concat(dayDashes[i] || []).forEach(function (l) {
      if (!l) return;
      b = b ? b.extend(l.getBounds()) : L.latLngBounds(l.getBounds().getSouthWest(), l.getBounds().getNorthEast());
    });
    return b && b.isValid() ? b : null;
  }

  function fitAll() {
    var pts = state.stops.map(function (s) {
      return [s.lat, s.lon];
    });
    if (state.start) pts.push([state.start.lat, state.start.lon]);
    if (pts.length === 1) map.setView(pts[0], 10);
    else if (pts.length > 1) map.fitBounds(pts, { padding: [50, 50], maxZoom: 12 });
  }

  /* -------------------------------------------------------- autocomplete */
  function Autocomplete(input, list, onPick) {
    var items = [];
    var active = -1;
    var ctrl = null;

    function close() {
      list.hidden = true;
      input.setAttribute("aria-expanded", "false");
      active = -1;
    }
    function message(text) {
      list.innerHTML = "";
      list.appendChild(el("li", { class: "msg", text: text }));
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }
    function render() {
      list.innerHTML = "";
      if (!items.length) return message("No matches. Try a nearby town or a different spelling.");
      items.forEach(function (it, i) {
        var li = el(
          "li",
          {
            role: "option",
            id: list.id + "-" + i,
            "aria-selected": i === active ? "true" : "false",
          },
          [el("b", { text: it.name }), it.kind ? el("span", { class: "kind", text: it.kind }) : null, it.sub ? el("small", { text: it.sub }) : null]
        );
        li.addEventListener("mousedown", function (e) {
          e.preventDefault();
          pick(i);
        });
        list.appendChild(li);
      });
      list.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }
    function pick(i) {
      var it = items[i];
      if (!it) return;
      close();
      input.value = "";
      onPick(it);
    }
    var search = debounce(function (q) {
      if (ctrl) ctrl.abort();
      ctrl = new AbortController();
      var c = map.getCenter();
      var url = PHOTON + "/api/?limit=7&q=" + encodeURIComponent(q) + "&lat=" + c.lat.toFixed(4) + "&lon=" + c.lng.toFixed(4);
      fetch(url, { signal: ctrl.signal })
        .then(function (r) {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.json();
        })
        .then(function (data) {
          items = (data.features || []).map(fromPhoton);
          active = items.length ? 0 : -1;
          render();
        })
        .catch(function (err) {
          if (err.name !== "AbortError") message("Search isn't responding. Check your connection and try again.");
        });
    }, 280);

    input.addEventListener("input", function () {
      var q = input.value.trim();
      if (q.length < 2) {
        if (ctrl) ctrl.abort();
        close();
        return;
      }
      message("Searching…");
      search(q);
    });
    input.addEventListener("keydown", function (e) {
      if (list.hidden) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!items.length) return;
        active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        render();
        input.setAttribute("aria-activedescendant", list.id + "-" + active);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (active >= 0) pick(active);
      } else if (e.key === "Escape") {
        close();
      }
    });
    input.addEventListener("blur", function () {
      setTimeout(close, 120);
    });
  }

  /* -------------------------------------------------------------- stops */
  function findDuplicate(p) {
    for (var i = 0; i < state.stops.length; i++) {
      var s = state.stops[i];
      if ((p.osm && s.osm === p.osm) || haversineKm(s, p) < 0.05) return s;
    }
    return null;
  }

  var lastAddedId = null;
  function addStop(p, opts) {
    var dup = findDuplicate(p);
    if (dup) {
      toast(dup.name + " is already a stop");
      return false;
    }
    var stop = {
      id: uid(),
      name: p.name,
      sub: p.sub || "",
      lat: p.lat,
      lon: p.lon,
      osm: p.osm || null,
      type: p.type || "",
      dur: "auto",
    };
    if (p.day) stop.day = p.day;
    applyDur(stop);
    if (opts && opts.at != null) state.stops.splice(opts.at, 0, stop);
    else state.stops.push(stop);
    lastAddedId = stop.id;
    commit();
    if (!opts || !opts.keepView) fitAll();
    toast("Added " + stop.name);
    return true;
  }
  function removeStop(id) {
    state.stops = state.stops.filter(function (s) {
      return s.id !== id;
    });
    commit();
  }
  function moveStop(id, dir) {
    var i = state.stops.findIndex(function (s) {
      return s.id === id;
    });
    var j = i + dir;
    if (i < 0 || j < 0 || j >= state.stops.length) return;
    var tmp = state.stops[i];
    state.stops[i] = state.stops[j];
    state.stops[j] = tmp;
    commit();
  }

  var ICON_UP = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18 15-6-6-6 6"/></svg>';
  var ICON_DOWN = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>';
  var ICON_X = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

  function iconBtn(svg, label, onClick, disabled) {
    var b = el("button", { type: "button", class: "icon-btn", "aria-label": label, title: label });
    b.innerHTML = svg;
    b.disabled = !!disabled;
    b.addEventListener("click", onClick);
    return b;
  }

  function renderStops() {
    var list = $("stops");
    list.innerHTML = "";
    state.stops.forEach(function (s, i) {
      var sel = el("select", { "aria-label": "Time at " + s.name });
      var suggested = TripCore.suggestedMinutes(s.type);
      [["auto", "Suggested (" + fmtMinutes(suggested) + ")"]].concat(TIME_OPTIONS).forEach(function (o) {
        var opt = el("option", { value: o[0], text: o[1] });
        if (o[0] === String(s.dur)) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener("change", function () {
        s.dur = sel.value;
        applyDur(s);
        commit();
      });

      var text = el("button", { type: "button", class: "stop__text", title: "Show on map" }, [
        el("b", { text: s.name }),
        s.sub ? el("span", { text: s.sub }) : null,
      ]);
      text.addEventListener("click", function () {
        map.flyTo([s.lat, s.lon], Math.max(map.getZoom(), 11), { duration: 0.6 });
      });

      var li = el("li", { class: "stop" + (s.id === lastAddedId ? " is-new" : "") }, [
        el("span", { class: "pin", "aria-hidden": "true", text: String(i + 1) }),
        text,
        el("div", { class: "stop__tools" }, [
          iconBtn(ICON_UP, "Move " + s.name + " earlier", function () {
            moveStop(s.id, -1);
          }, i === 0),
          iconBtn(ICON_DOWN, "Move " + s.name + " later", function () {
            moveStop(s.id, 1);
          }, i === state.stops.length - 1),
          iconBtn(ICON_X, "Remove " + s.name, function () {
            removeStop(s.id);
          }),
        ]),
        el("div", { class: "stop__time" }, [el("label", null, ["Time there", sel]), ownDayToggle(s)]),
      ]);
      list.appendChild(li);
    });
    lastAddedId = null;
    $("stops-empty").hidden = state.stops.length > 0;
    $("clear-all").hidden = state.stops.length < 2;
  }

  // "Own day": the stop gets a day to itself instead of being packed in with others.
  function ownDayToggle(s) {
    var box = el("input", { type: "checkbox" });
    box.checked = !!s.day;
    box.addEventListener("change", function () {
      if (box.checked) s.day = s.id;
      else delete s.day;
      commit();
    });
    return el("label", { class: "own-day", title: "Give " + s.name + " a day to itself" }, [box, "Own day"]);
  }

  /* -------------------------------------------------------- trip length */
  // Stored as startDate + days; the return date is derived so the two can't disagree.
  var MAX_DAYS = 30;
  var dateInput = $("start-date");
  var endInput = $("end-date");
  var daysInput = $("days");

  function clampDays(n) {
    n = parseInt(n, 10);
    if (isNaN(n)) n = 1;
    return Math.min(MAX_DAYS, Math.max(1, n));
  }
  function renderLength() {
    dateInput.value = state.startDate || "";
    daysInput.value = state.days;
    var d = parseISO(state.startDate);
    var out = $("date-summary");
    if (!d) {
      endInput.value = "";
      endInput.removeAttribute("min");
      out.textContent = "Pick a date. Daylight, opening hours and road closures all depend on it.";
      return;
    }
    var end = TripCore.addDays(d, state.days - 1);
    endInput.value = isoDate(end);
    endInput.min = state.startDate;
    endInput.max = isoDate(TripCore.addDays(d, MAX_DAYS - 1));
    var nights = state.days - 1;
    out.textContent =
      state.days === 1
        ? "Day trip · " + fmtDate(d)
        : state.days + " days, " + nights + (nights === 1 ? " night" : " nights") + " · " + fmtDate(d) + " → " + fmtDate(end);
  }
  dateInput.addEventListener("change", function () {
    state.startDate = dateInput.value;
    commit();
  });
  endInput.addEventListener("change", function () {
    var s = parseISO(state.startDate);
    var e = parseISO(endInput.value);
    if (!e) return renderLength();
    if (!s) {
      // Only a return date so far: count back from it.
      state.startDate = isoDate(TripCore.addDays(e, -(state.days - 1)));
    } else {
      var n = Math.round((e - s) / 86400000) + 1;
      if (n < 1) {
        toast("The return date can't be before you leave");
        n = 1;
      } else if (n > MAX_DAYS) {
        toast("Trips can be up to " + MAX_DAYS + " days");
      }
      state.days = clampDays(n);
    }
    commit();
  });
  daysInput.addEventListener("change", function () {
    state.days = clampDays(daysInput.value);
    commit();
  });
  $("days-minus").addEventListener("click", function () {
    state.days = clampDays(state.days - 1);
    commit();
  });
  $("days-plus").addEventListener("click", function () {
    state.days = clampDays(state.days + 1);
    commit();
  });

  /* -------------------------------------------------------------- start */
  function setStart(p, opts) {
    state.start = { name: p.name, sub: p.sub || "", lat: p.lat, lon: p.lon };
    commit();
    if (!opts || !opts.keepView) {
      if (state.stops.length) fitAll();
      else map.setView([p.lat, p.lon], 9);
    }
  }
  // Start pin dropped somewhere new: move now, name the spot once the reverse lookup answers.
  function moveStart(ll) {
    var lat = ll.lat;
    var lon = ll.lng;
    state.start = { name: "Dropped pin", sub: "", lat: lat, lon: lon };
    commit();
    if (state.view === "check") runCheck();
    reverse(lat, lon)
      .then(function (p) {
        if (!state.start || state.start.lat !== lat || state.start.lon !== lon) return; // moved again since
        var town = p.city || p.town || p.village || p.district || p.county;
        state.start.name = town || p.name || "Dropped pin";
        state.start.sub = [p.street && p.street !== state.start.name ? p.street : null, p.state].filter(Boolean).join(", ");
        commit();
        if (state.view === "check" && check.result && check.result.key === tripKey()) plan(check.result);
        toast("Starting from " + state.start.name);
      })
      .catch(function () {
        toast("Start moved");
      });
  }
  function renderStart() {
    var has = !!state.start;
    $("start-card").hidden = !has;
    $("start-hint").hidden = !has;
    $("start-search").hidden = has;
    if (has) {
      $("start-name").textContent = state.start.name;
      $("start-sub").textContent = state.start.sub || state.start.lat.toFixed(3) + ", " + state.start.lon.toFixed(3);
    }
    $("round-trip").checked = state.roundTrip;
  }
  $("start-change").addEventListener("click", function () {
    $("start-card").hidden = true;
    $("start-search").hidden = false;
    $("start-input").focus();
  });
  $("round-trip").addEventListener("change", function (e) {
    state.roundTrip = e.target.checked;
    commit();
  });

  function reverse(lat, lon) {
    return fetch(PHOTON + "/reverse?limit=1&lat=" + lat.toFixed(5) + "&lon=" + lon.toFixed(5))
      .then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (data) {
        var f = (data.features || [])[0];
        return f ? f.properties || {} : {};
      });
  }

  function locate(fromButton) {
    if (!navigator.geolocation) {
      if (fromButton) toast("This browser can't share your location");
      return;
    }
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        var lat = pos.coords.latitude;
        var lon = pos.coords.longitude;
        setStart({ name: "My location", sub: "", lat: lat, lon: lon });
        reverse(lat, lon)
          .then(function (p) {
            var town = p.city || p.town || p.village || p.county || p.name;
            if (state.start && state.start.name === "My location") {
              state.start.sub = [town, p.state].filter(Boolean).join(", ");
              commit();
            }
          })
          .catch(function () {});
      },
      function () {
        if (fromButton) toast("Location is blocked. Search for your starting city instead.");
      },
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 600000 }
    );
  }
  $("use-location").addEventListener("click", function () {
    locate(true);
  });

  /* ----------------------------------------------------------- near here */
  var KIND_LABELS = {
    "tourism=attraction": "Attraction",
    "tourism=viewpoint": "Viewpoint",
    "tourism=museum": "Museum",
    "tourism=zoo": "Zoo",
    "tourism=aquarium": "Aquarium",
    "tourism=theme_park": "Theme park",
    "tourism=gallery": "Gallery",
    "natural=beach": "Beach",
    "natural=peak": "Peak",
    "natural=volcano": "Volcano",
    "natural=waterfall": "Waterfall",
    "waterway=waterfall": "Waterfall",
    "natural=cave_entrance": "Cave",
    "natural=arch": "Rock arch",
    "natural=hot_spring": "Hot spring",
    "natural=glacier": "Glacier",
    "boundary=national_park": "National park",
    "boundary=protected_area": "Protected area",
    "leisure=nature_reserve": "Nature reserve",
    "leisure=park": "Park",
    "historic=castle": "Castle",
    "historic=fort": "Fort",
    "historic=monument": "Monument",
    "historic=ruins": "Ruins",
    "man_made=lighthouse": "Lighthouse",
  };
  var KIND_RANK = {
    Attraction: 0, Viewpoint: 0, Waterfall: 0, Beach: 0, "National park": 0, Peak: 1, Volcano: 0,
    "Hot spring": 0, Glacier: 0, "Rock arch": 0, Cave: 1, Lighthouse: 1, Museum: 1, Zoo: 1, Aquarium: 1,
    "Theme park": 1, Castle: 1, Fort: 1, Ruins: 1, Monument: 2, Gallery: 2, "Nature reserve": 1, "Protected area": 2, Park: 4,
  };

  /* Photon reverse search filtered to sightseeing tags: fast, no key, nearest first. */
  function fetchNearby(origin, radiusM) {
    var tags = Object.keys(KIND_LABELS)
      .map(function (k) {
        return "&osm_tag=" + encodeURIComponent(k.replace("=", ":"));
      })
      .join("");
    var url =
      PHOTON + "/reverse?limit=40&radius=" + Math.round(radiusM / 1000) +
      "&lat=" + origin.lat.toFixed(5) + "&lon=" + origin.lon.toFixed(5) + tags;
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, 12000);
    return fetch(url, { signal: ctrl.signal }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  function rankNearby(features, origin, radiusM) {
    var seen = {};
    var out = [];
    features.forEach(function (f) {
      var p = f.properties || {};
      var c = f.geometry && f.geometry.coordinates;
      if (!c || !p.name) return;
      var kind = KIND_LABELS[p.osm_key + "=" + p.osm_value] || "Place";
      // Skip generic labels like a park literally named "Park".
      if (p.name.toLowerCase() === kind.toLowerCase()) return;
      var key = p.name.toLowerCase();
      if (seen[key]) return;
      seen[key] = true;
      var pt = { lat: c[1], lon: c[0] };
      var km = haversineKm(origin, pt);
      if (km * 1000 > radiusM * 1.05) return;
      var big = p.extent ? 0.5 : 0; // features with an area tend to be the bigger draws
      var score = (KIND_RANK[kind] != null ? KIND_RANK[kind] : 3) - big + (km / (radiusM / 1000)) * 3;
      out.push({ name: p.name, kind: kind, type: placeType(p), lat: pt.lat, lon: pt.lon, km: km, osm: p.osm_type && p.osm_id ? p.osm_type + p.osm_id : null, score: score });
    });
    out.sort(function (a, b) {
      return a.score - b.score;
    });
    return out.slice(0, 12);
  }

  function fmtDist(km) {
    var mi = km / KM_PER_MI;
    return mi < 0.2 ? "right here" : (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + " mi";
  }

  var nearSpot = null;
  var nearRadius = 15000;
  var nearReq = 0;
  var nearTown = "";

  function openNearHere(latlng) {
    nearSpot = { lat: latlng.lat, lon: latlng.lng };
    nearTown = "";
    nearLayer.clearLayers();
    L.circleMarker(latlng, { radius: 7, color: "#fff", weight: 2, fillColor: accentColor(), fillOpacity: 1 }).addTo(nearLayer);

    var spotName = el("b", { text: "Finding this spot…" });
    var spotSub = el("span", { text: latlng.lat.toFixed(4) + ", " + latlng.lng.toFixed(4) });
    var dayTarget = state.view === "check" ? (editDay != null ? editDayNum() : ideas.open ? freeDayNum() : null) : null;
    var spotBtn = el("button", { type: "button", class: "add-btn add-btn--solid", text: dayTarget ? "+ Add to Day " + dayTarget : "+ Add stop", disabled: "" });
    var list = el("ul", { class: "nh__list" });
    var radiusWrap = el("div", { class: "nh__radius", role: "group", "aria-label": "Search radius" });
    [[5000, "5 km"], [15000, "15 km"], [40000, "40 km"]].forEach(function (o) {
      var b = el("button", { type: "button", class: o[0] === nearRadius ? "is-on" : "", text: o[1] });
      b.addEventListener("click", function () {
        nearRadius = o[0];
        radiusWrap.querySelectorAll("button").forEach(function (x) {
          x.classList.toggle("is-on", x === b);
        });
        loadNearby(list);
      });
      radiusWrap.appendChild(b);
    });

    var content = el("div", { class: "nh" }, [
      el("div", { class: "nh__eyebrow", text: dayTarget ? "Near here · adding to Day " + dayTarget : "Near here" }),
      el("div", { class: "nh__spot" }, [el("div", null, [spotName, spotSub]), spotBtn]),
      el("div", { class: "nh__head" }, [el("span", { text: "Things to see nearby" }), radiusWrap]),
      list,
    ]);

    var spot = { name: "Dropped pin", sub: "", lat: latlng.lat, lon: latlng.lng, osm: null };
    spotBtn.addEventListener("click", function () {
      if (addPlace(spot)) {
        spotBtn.disabled = true;
        spotBtn.textContent = "Added";
      }
    });

    reverse(latlng.lat, latlng.lng)
      .then(function (p) {
        var good = /^(natural|tourism|leisure|place|boundary|historic|waterway)$/.test(p.osm_key || "");
        var town = p.city || p.town || p.village || p.district || p.county;
        var name = good && p.name ? p.name : town ? "Near " + town : p.name || "Dropped pin";
        nearTown = town || "";
        spot.name = name;
        spot.type = good && p.name ? placeType(p) : "";
        spot.sub = [good ? town : null, p.state].filter(Boolean).join(", ");
        spotName.textContent = name;
        spotSub.textContent = spot.sub || spotSub.textContent;
      })
      .catch(function () {
        spotName.textContent = "Dropped pin";
      })
      .then(function () {
        spotBtn.disabled = false;
      });

    L.popup({ maxWidth: 300, minWidth: 260, autoPanPadding: [30, 30] })
      .setLatLng(latlng)
      .setContent(content)
      .openOn(map);

    loadNearby(list);
  }

  function loadNearby(list) {
    var req = ++nearReq;
    var origin = nearSpot;
    list.innerHTML = "";
    list.appendChild(el("li", { class: "nh__msg", text: "Looking for things to see…" }));
    nearLayer.eachLayer(function (l) {
      if (l.options && l.options.isNearby) nearLayer.removeLayer(l);
    });
    fetchNearby(origin, nearRadius)
      .then(function (data) {
        if (req !== nearReq) return;
        var items = rankNearby(data.features || [], origin, nearRadius);
        list.innerHTML = "";
        if (!items.length) {
          list.appendChild(el("li", { class: "nh__msg", text: "Nothing listed within this distance. Try a wider radius." }));
          return;
        }
        items.forEach(function (it) {
          var dot = L.circleMarker([it.lat, it.lon], {
            radius: 5, color: "#fff", weight: 1.5, fillColor: "#16181d", fillOpacity: 0.85, isNearby: true,
          })
            .bindTooltip(it.name)
            .addTo(nearLayer);
          var already = !!findDuplicate(it);
          var btn = el("button", { type: "button", class: "add-btn", text: already ? "Added" : "+ Add" });
          btn.disabled = already;
          btn.addEventListener("click", function () {
            if (addPlace({ name: it.name, sub: [it.kind, nearTown].filter(Boolean).join(" · "), lat: it.lat, lon: it.lon, osm: it.osm, type: it.type })) {
              btn.disabled = true;
              btn.textContent = "Added";
            }
          });
          var li = el("li", { class: "nh__item" }, [
            el("div", null, [el("b", { text: it.name }), el("span", { text: it.kind + " · " + fmtDist(it.km) })]),
            btn,
          ]);
          li.addEventListener("mouseenter", function () {
            dot.setStyle({ fillColor: accentColor(), radius: 8 });
          });
          li.addEventListener("mouseleave", function () {
            dot.setStyle({ fillColor: "#16181d", radius: 5 });
          });
          list.appendChild(li);
        });
      })
      .catch(function () {
        if (req !== nearReq) return;
        list.innerHTML = "";
        list.appendChild(el("li", { class: "nh__msg", text: "Couldn't load nearby places right now. You can still add this spot, or search by name." }));
      });
  }

  map.on("click", function (e) {
    if (state.view === "check" && (editDay != null || ideas.open)) {
      openNearHere(e.latlng);
      return;
    }
    if (state.view !== "stops") {
      toast(state.view === "check" ? "Click Edit on a day, or Plan it on a free day, to add places to it" : "Go back to Edit stops to add places");
      return;
    }
    openNearHere(e.latlng);
  });
  map.on("popupclose", function () {
    nearLayer.clearLayers();
    nearReq++;
  });

  /* ------------------------------------------------- summary + continue */
  function renderSummary() {
    var total = state.stops.reduce(function (a, s) {
      return a + s.minutes;
    }, 0);
    var km = 0;
    var pts = [];
    if (state.start) pts.push(state.start);
    pts = pts.concat(state.stops);
    if (state.start && state.roundTrip && state.stops.length) pts.push(state.start);
    for (var i = 1; i < pts.length; i++) km += haversineKm(pts[i - 1], pts[i]);

    var s = $("summary");
    s.innerHTML = "";
    var n = state.stops.length;
    s.appendChild(el("span", null, [el("b", { text: String(n) }), n === 1 ? " stop" : " stops"]));
    s.appendChild(el("span", null, [el("b", { text: String(state.days) }), state.days === 1 ? " day" : " days"]));
    if (total) s.appendChild(el("span", null, [el("b", { text: fmtMinutes(total) }), " at stops"]));
    var nights = state.stops.reduce(function (a, st) {
      return a + (st.nights || 0);
    }, 0);
    if (nights) s.appendChild(el("span", null, [el("b", { text: String(nights) }), nights === 1 ? " planned night" : " planned nights"]));
    if (km > 0) s.appendChild(el("span", { title: "Straight-line distance. The real drive is longer; the route check works it out." }, [el("b", { text: "~" + Math.round(km / KM_PER_MI) + " mi" }), " straight-line"]));

    var why = blocker();
    $("continue").disabled = !!why;
    $("continue-why").textContent = why;
  }

  function blocker() {
    return !state.startDate
      ? "Pick a start date to continue."
      : !state.start
      ? "Set a starting point to continue."
      : !state.stops.length
      ? "Add at least one stop to continue."
      : "";
  }

  $("continue").addEventListener("click", function () {
    if (blocker()) return;
    setView("check");
  });

  /* ------------------------------------------------------- step 2: check */
  // Public OSRM servers (OpenStreetMap data, no key, CORS enabled). Second one is a fallback.
  var ROUTERS = ["https://routing.openstreetmap.de/routed-car", "https://router.project-osrm.org"];
  var check = { result: null, loading: false, error: null, req: 0, cache: {} };

  /* ------------------------------------------------------ travel modes */
  // How you get from one point to the next. Driving and walking/biking times come from OSRM;
  // the rest are estimated from the drive (or the straight line, over water and in the air).
  // Fares are rough typical prices, labeled as estimates. noSplit: can't stop part-way for the night.
  var MODES = [
    ["drive", "Drive", { verb: "Drive" }],
    ["walk", "Walk", { verb: "Walk", car: false, osrm: "routed-foot", gmaps: "walking" }],
    ["bike", "Bike", { verb: "Bike", car: false, osrm: "routed-bike", gmaps: "bicycling" }],
    ["bus", "Bus", { verb: "Bus", car: false, noSplit: true, gmaps: "transit" }],
    ["train", "Train", { verb: "Train", car: false, noSplit: true, gmaps: "transit" }],
    ["rideshare", "Uber / Lyft", { verb: "Uber / Lyft", car: false, noSplit: true }],
    ["taxi", "Taxi", { verb: "Taxi", car: false, noSplit: true }],
    ["ferry", "Ferry (walk on)", { verb: "Ferry", car: false, noSplit: true, gmaps: "transit", line: true }],
    ["carferry", "Ferry with car", { verb: "Car ferry", car: false, noSplit: true, line: true }],
    ["flight", "Flight", { verb: "Fly", car: false, noSplit: true, line: true }],
  ];
  var MODE = {};
  MODES.forEach(function (m) {
    MODE[m[0]] = { id: m[0], label: m[1], verb: m[2].verb, car: m[2].car !== false, noSplit: !!m[2].noSplit, osrm: m[2].osrm, gmaps: m[2].gmaps, line: !!m[2].line };
  });
  var modeRoutes = {}; // "walk|lon,lat;lon,lat" -> {dur, dist, geom} | {pending} | {failed}

  // Stable ids for each route point, so a leg's mode survives re-planning (not reordering).
  function legKey(k) {
    var ids = ["start"].concat(
      state.stops.map(function (s) {
        return s.id;
      })
    );
    if (state.roundTrip) ids.push("start");
    return ids[k] + ">" + ids[k + 1];
  }
  function modeOf(k) {
    var m = (state.legModes || {})[legKey(k)];
    return MODE[m] ? m : "drive";
  }
  function ensureModeRoute(mode, a, b) {
    var key = mode + "|" + coordStr([a, b]);
    if (modeRoutes[key]) return modeRoutes[key];
    var entry = (modeRoutes[key] = { pending: true });
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, 15000);
    fetch("https://routing.openstreetmap.de/" + MODE[mode].osrm + "/route/v1/driving/" + coordStr([a, b]) + "?overview=full&geometries=geojson", { signal: ctrl.signal })
      .then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (d) {
        if (d.code !== "Ok" || !d.routes || !d.routes[0]) throw new Error(d.code);
        var rt = d.routes[0];
        modeRoutes[key] = { dur: rt.duration, dist: rt.distance, geom: rt.geometry.coordinates };
      })
      .catch(function () {
        modeRoutes[key] = { failed: true };
      })
      .then(function () {
        if (check.result && check.result.plan && check.result.key === tripKey()) plan(check.result);
      });
    return entry;
  }
  // Each leg as the scheduler sees it, in its chosen mode.
  function modeLegs(data) {
    var pts = routePoints();
    return data.legs.map(function (L, k) {
      var mode = modeOf(k);
      var M = MODE[mode];
      var a = pts[k];
      var b = pts[k + 1];
      var air = haversineKm(a, b) * 1000; // meters, straight line
      var out = { dur: L.dur, dist: L.dist, mode: mode, car: M.car, noSplit: M.noSplit, road: L.dist, roadDur: L.dur, estimated: mode !== "drive" };
      if (M.osrm) {
        var r = ensureModeRoute(mode, a, b);
        if (r.dur != null) {
          out.dur = r.dur;
          out.dist = r.dist;
          out.geom = r.geom;
          out.estimated = false;
        } else {
          out.dur = L.dist / (mode === "walk" ? 1.3 : 4.2); // ~4.7 km/h walking, ~15 km/h biking
          out.loading = !!r.pending;
        }
      } else if (mode === "bus") out.dur = L.dur * 1.35 + 20 * 60; // stops, transfers, waiting
      else if (mode === "train") out.dur = L.dur + 45 * 60; // getting to and from stations
      else if (mode === "rideshare" || mode === "taxi") out.dur = L.dur + 10 * 60; // waiting for the pickup
      else if (mode === "ferry" || mode === "carferry") {
        out.dist = air;
        out.dur = air / (28 / 3.6) + (mode === "carferry" ? 55 : 40) * 60; // ~15 knots plus boarding
      } else if (mode === "flight") {
        out.dist = air;
        out.dur = (air / 1000 / 750) * 3600 + 2.75 * 3600; // airports, security, boarding, getting out
      }
      out.fare = fareFor(out);
      return out;
    });
  }
  // Typical one-way price for the whole group, in dollars.
  function fareFor(leg) {
    var people = logi().travelers || 1;
    var mi = leg.dist / 1609.344;
    var roadMi = leg.road / 1609.344;
    var min = leg.roadDur / 60;
    var cars = Math.ceil(people / 4);
    switch (leg.mode) {
      case "bus":
        return people * (roadMi < 25 ? 2.5 : Math.max(12, 0.13 * roadMi));
      case "train":
        return people * Math.max(15, 0.28 * roadMi);
      case "rideshare":
        return cars * Math.max(10, 5.5 + 1.2 * roadMi + 0.35 * min) * costLevel();
      case "taxi":
        return cars * Math.max(12, 3.5 + 2.8 * roadMi + 0.5 * min) * costLevel();
      case "ferry":
        return people * Math.max(9, 1.0 * mi);
      case "carferry":
        return Math.max(18, 2.2 * mi) + (people - 1) * Math.max(9, 1.0 * mi); // car and driver, then passengers
      case "flight":
        return people * Math.max(90, 50 + 0.14 * mi);
    }
    return 0;
  }
  // Line to draw for each leg: the road for driving and road-like modes, a straight line over water and air.
  function legGeometry(data, legs) {
    var pts = routePoints();
    return data.legGeoms.map(function (g, k) {
      var leg = legs[k];
      if (leg && leg.geom) return leg.geom;
      if (leg && MODE[leg.mode].line) return [[pts[k].lon, pts[k].lat], [pts[k + 1].lon, pts[k + 1].lat]];
      return g;
    });
  }
  function directionsLink(k, mode) {
    var pts = routePoints();
    var a = pts[k];
    var b = pts[k + 1];
    if (mode === "flight") return "https://www.google.com/travel/flights?q=" + encodeURIComponent("Flights from " + a.name + " to " + b.name);
    return "https://www.google.com/maps/dir/?api=1&origin=" + a.lat.toFixed(5) + "," + a.lon.toFixed(5) + "&destination=" + b.lat.toFixed(5) + "," + b.lon.toFixed(5) + "&travelmode=" + (MODE[mode].gmaps || "driving");
  }
  function setMode(k, mode) {
    state.legModes = state.legModes || {};
    if (mode === "drive") delete state.legModes[legKey(k)];
    else state.legModes[legKey(k)] = mode;
    save();
    if (check.result) plan(check.result);
  }

  function routePoints() {
    var pts = [{ name: state.start.name, lat: state.start.lat, lon: state.start.lon }];
    state.stops.forEach(function (s) {
      pts.push({ name: s.name, lat: s.lat, lon: s.lon });
    });
    if (state.roundTrip) pts.push(pts[0]);
    return pts;
  }
  function coordStr(pts) {
    return pts
      .map(function (p) {
        return p.lon.toFixed(5) + "," + p.lat.toFixed(5);
      })
      .join(";");
  }
  // Anything that changes the drive itself; dates and the day window only change the schedule.
  function tripKey() {
    if (!state.start || !state.stops.length) return "";
    return coordStr(routePoints());
  }

  function osrm(path, i) {
    i = i || 0;
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, 15000);
    return fetch(ROUTERS[i] + path, { signal: ctrl.signal })
      .then(function (r) {
        clearTimeout(timer);
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      })
      .then(function (d) {
        if (d.code !== "Ok") {
          var e = new Error(d.message || d.code);
          e.noRoute = d.code === "NoRoute" || d.code === "NoSegment";
          throw e;
        }
        return d;
      })
      .catch(function (err) {
        if (!err.noRoute && i + 1 < ROUTERS.length) return osrm(path, i + 1);
        throw err;
      });
  }

  function fetchRoute(key) {
    if (check.cache[key]) return Promise.resolve(check.cache[key]);
    var pts = routePoints();
    var uniq = [pts[0]].concat(pts.slice(1, 1 + state.stops.length)); // start + stops
    var route = osrm("/route/v1/driving/" + coordStr(pts) + "?overview=full&geometries=geojson");
    var table =
      state.stops.length > 1
        ? osrm("/table/v1/driving/" + coordStr(uniq) + "?annotations=duration,distance")
        : Promise.resolve(null);
    return Promise.all([route, table]).then(function (r) {
      var rt = r[0].routes[0];
      var data = {
        key: key,
        legs: rt.legs.map(function (l) {
          var f = TripCore.roadFactor(l.distance, l.duration);
          return { dur: l.duration * f, raw: l.duration, dist: l.distance, factor: f };
        }),
        legGeoms: TripCore.splitGeometry(
          rt.geometry.coordinates,
          r[0].waypoints.map(function (w) {
            return w.location;
          })
        ),
        matrix: r[1]
          ? r[1].durations.map(function (row, i) {
              return row.map(function (dur, j) {
                var dist = r[1].distances ? r[1].distances[i][j] : 0;
                return dur == null ? Infinity : dur * TripCore.roadFactor(dist, dur);
              });
            })
          : null,
        distances: r[1] ? r[1].distances : null,
      };
      check.cache[key] = data;
      return data;
    });
  }

  function runCheck() {
    var key = tripKey();
    if (!key) return setView("stops");
    if (check.result && check.result.key === key) {
      plan(check.result);
      return;
    }
    var req = ++check.req;
    check.loading = true;
    check.error = null;
    renderCheck();
    renderLogistics();
    fetchRoute(key)
      .then(function (data) {
        if (req !== check.req) return;
        check.loading = false;
        check.result = data;
        plan(data);
        fitRoute();
      })
      .catch(function (err) {
        if (req !== check.req) return;
        check.loading = false;
        check.error = err && err.noRoute
          ? "There's no drivable route between some of these stops. One may be on an island or off the road network."
          : "Couldn't reach the routing service. Check your connection and try again.";
        renderCheck();
        renderLogistics();
      });
  }

  // Schedule the fetched route into days. Cheap, so it reruns on every setting change.
  // Per-driving-day leave times, saved as "HH:MM", handed to the scheduler as hours.
  function leaveHours() {
    var out = {};
    Object.keys(state.leaveAt || {}).forEach(function (k) {
      var m = /^(\d{1,2}):(\d{2})$/.exec(state.leaveAt[k]);
      if (m) out[k] = +m[1] + +m[2] / 60;
    });
    return out;
  }
  function numeric(a, b) {
    return a - b;
  }
  // Optional daily driving limit, saved as {value, unit: "hr" | "mi"}.
  function maxDrive() {
    var m = state.maxDrive || {};
    var v = parseFloat(m.value);
    if (!(v > 0)) return { ms: 0, m: 0 };
    return m.unit === "mi" ? { ms: 0, m: v * 1609.344 } : { ms: Math.min(24, v) * 3600000, m: 0 };
  }
  // Where the spare days sit: each n means "after n driving days". Unplaced ones go at the end.
  function normFree(used, stored) {
    var free = Math.max(0, state.days - used);
    var at = (stored || [])
      .map(function (n) {
        return Math.max(0, Math.min(used, n | 0));
      })
      .sort(numeric)
      .slice(0, free);
    while (at.length < free) at.push(used);
    return at;
  }

  function plan(data) {
    var startDate = parseISO(state.startDate);
    data.modeLegs = modeLegs(data);
    data.geoms = legGeometry(data, data.modeLegs);
    var opts = {
      points: routePoints(),
      legs: data.modeLegs,
      stops: state.stops,
      roundTrip: state.roundTrip,
      startDate: startDate,
      mode: state.windowMode || "daylight",
      leaveAt: leaveHours(),
      freeAt: state.freeAt || [],
      lunchMs: (logi().food.lunch || 0) * 60000,
      maxDriveMs: maxDrive().ms,
      maxDriveM: maxDrive().m,
    };
    data.plan = TripCore.schedule(opts);
    data.free = normFree(data.plan.daysUsed, state.freeAt);
    if (data.free.join() !== opts.freeAt.join()) {
      // Placement changed once the day count was known: reschedule so dates line up.
      opts.freeAt = data.free;
      data.plan = TripCore.schedule(opts);
      data.free = normFree(data.plan.daysUsed, data.free);
    }
    // A free day that just got its first stop opens for editing, so more places land on it.
    if (pendingGroup) {
      data.plan.days.forEach(function (d) {
        d.items.forEach(function (it) {
          if (pendingGroup && it.kind === "visit" && state.stops[it.stop] && state.stops[it.stop].day === pendingGroup) {
            editDay = d.index;
            highlightDay = d.index;
            pendingGroup = null;
          }
        });
      });
      pendingGroup = null;
    }
    var minutes = state.stops.map(function (s) {
      return s.minutes;
    });
    data.better = null;
    data.drops = [];
    if (data.matrix) {
      var current = state.stops.map(function (_, i) {
        return i + 1;
      });
      data.better = TripCore.suggestOrder({
        matrix: data.matrix,
        distances: data.distances,
        start: { name: state.start.name, lat: state.start.lat, lon: state.start.lon },
        stops: state.stops,
        roundTrip: state.roundTrip,
        startDate: startDate,
        mode: state.windowMode || "daylight",
        leaveAt: opts.leaveAt,
        lunchMs: opts.lunchMs,
        maxDriveMs: opts.maxDriveMs,
        maxDriveM: opts.maxDriveM,
      });
      data.drops = TripCore.dropSavings(data.matrix, current, minutes, state.roundTrip);
    }
    renderCheck();
    renderLogistics();
    drawMap();
  }

  function fitRoute() {
    var b = null;
    lineLayer.eachLayer(function (l) {
      if (l.getBounds) b = b ? b.extend(l.getBounds()) : L.latLngBounds(l.getBounds().getSouthWest(), l.getBounds().getNorthEast());
    });
    if (b && b.isValid()) map.fitBounds(b, { padding: [40, 40] });
  }

  function fmtTime(d) {
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s?([AP])M$/i, function (_, x) {
      return x.toLowerCase() + "m";
    });
  }
  function fmtDur(ms) {
    var m = Math.round(ms / 60000);
    if (m < 60) return m + " min";
    var h = Math.floor(m / 60);
    var r = m % 60;
    return h + " hr" + (r ? " " + r + " min" : "");
  }
  function fmtMi(meters) {
    var mi = meters / 1609.344;
    return (mi < 10 ? mi.toFixed(1) : Math.round(mi)) + " mi";
  }
  function plural(n, word) {
    return n + " " + word + (n === 1 ? "" : "s");
  }

  function renderCheck() {
    var status = $("check-status");
    var body = $("check-body");
    status.innerHTML = "";
    if (check.loading) {
      body.hidden = true;
      status.appendChild(el("div", { class: "loading" }, [el("span", { class: "spinner", "aria-hidden": "true" }), "Working out drive times…"]));
      return;
    }
    if (check.error) {
      body.hidden = true;
      var retry = el("button", { type: "button", class: "btn-secondary", text: "Try again" });
      retry.addEventListener("click", runCheck);
      status.appendChild(el("div", { class: "check-error" }, [el("p", { text: check.error }), retry]));
      return;
    }
    var data = check.result;
    if (!data || !data.plan) return;
    body.hidden = false;
    var p = data.plan;
    var used = p.daysUsed;
    var have = state.days;
    var spare = have - used;
    var mode = state.windowMode || "daylight";
    var windowWord = mode === "daylight" ? "daylight" : "your day window";
    var busiest = p.days.reduce(function (a, d) {
      return d.util > a.util ? d : a;
    }, p.days[0]);
    var overDays = p.days.filter(function (d) {
      return d.over > 5 * 60000;
    });

    // Verdict
    var tone, title, sub;
    if (used > have) {
      tone = "bad";
      title = "Needs about " + plural(used, "day") + ". You have " + have + ".";
      sub = "That's " + plural(used - have, "day") + " more than your dates allow. See the options below.";
    } else if (overDays.length) {
      tone = "warn";
      title = "Fits in " + used + " of " + plural(have, "day") + ", with a long day";
      sub = "Day " + (overDays[0].dayNum + 1) + " runs " + fmtDur(overDays[0].over) + " past the end of " + windowWord + ".";
    } else if (spare === 0 && busiest.util > 0.9) {
      tone = "warn";
      title = "Fits, but every day is full";
      sub = "Day " + (busiest.dayNum + 1) + " uses " + Math.round(busiest.util * 100) + "% of its " + windowWord + ". One delay and you're out of time.";
    } else {
      tone = "good";
      title = spare > 0 ? "Fits in " + used + " of " + plural(have, "day") : "Fits in all " + plural(have, "day");
      sub =
        (spare > 0 ? plural(spare, "spare day") + ". " : "") +
        "Busiest is Day " + (busiest.dayNum + 1) + ": " + fmtDur(busiest.busy) + " of " + fmtDur(busiest.window) + " " + windowWord + ".";
    }
    var v = $("verdict");
    v.className = "verdict verdict--" + tone;
    v.innerHTML = "";
    v.appendChild(el("b", { text: title }));
    v.appendChild(el("span", { text: sub }));

    // Totals
    var driveMs = 0;
    var dist = 0;
    var fares = 0;
    var allDrive = true;
    data.modeLegs.forEach(function (l) {
      driveMs += l.dur * 1000;
      dist += l.dist;
      fares += l.fare || 0;
      if (l.mode !== "drive") allDrive = false;
    });
    // Actual time at stops as scheduled, so an overnight stay counts the afternoon spent there.
    var visitMs = p.days.reduce(function (a, d) {
      return a + d.visitMs;
    }, 0);
    var t = $("totals");
    t.innerHTML = "";
    var tot = [[allDrive ? "Driving" : "Travel", fmtDur(driveMs)], ["Distance", fmtMi(dist)], ["At stops", fmtDur(visitMs)]];
    if (fares) tot.push(["Fares", "~" + money(fares)]);
    tot.forEach(function (x) {
      t.appendChild(el("div", null, [el("dt", { text: x[0] }), el("dd", { text: x[1] })]));
    });

    // Suggestions
    var list = $("suggest-list");
    list.innerHTML = "";
    if (data.better) {
      var names = data.better.order
        .map(function (i) {
          return state.stops[i - 1].name;
        })
        .join(" → ");
      var useBtn = el("button", { type: "button", class: "add-btn", text: "Use this order" });
      useBtn.addEventListener("click", function () {
        var order = data.better.order;
        state.stops = order.map(function (i) {
          return state.stops[i - 1];
        });
        commit();
        runCheck();
        toast("Stops reordered");
      });
      var gain =
        data.better.days < data.better.curDays
          ? "fits in " + plural(data.better.days, "day") + " instead of " + data.better.curDays
          : data.better.saved > 60
          ? "saves " + fmtDur(data.better.saved * 1000) + " of driving"
          : "shorter days";
      list.appendChild(
        el("li", null, [el("div", null, [el("b", { text: "Visit in a better order: " + gain }), el("span", { text: names })]), useBtn])
      );
    }
    if (used > have) {
      var addBtn = el("button", { type: "button", class: "add-btn", text: "Add " + plural(used - have, "day") });
      addBtn.addEventListener("click", function () {
        state.days = Math.min(MAX_DAYS, used);
        commit();
        runCheck();
      });
      list.appendChild(
        el("li", null, [
          el("div", null, [el("b", { text: "Stay longer" }), el("span", { text: "Return on " + fmtDate(TripCore.addDays(parseISO(state.startDate), used - 1)) })]),
          addBtn,
        ])
      );
      data.drops.slice(0, 3).forEach(function (d) {
        var s = state.stops[d.stop];
        var btn = el("button", { type: "button", class: "add-btn", text: "Remove" });
        btn.addEventListener("click", function () {
          removeStop(s.id);
          runCheck();
          toast("Removed " + s.name);
        });
        list.appendChild(
          el("li", null, [el("div", null, [el("b", { text: "Skip " + s.name }), el("span", { text: "Saves about " + fmtDur(d.seconds * 1000) + " of driving and visiting" })]), btn])
        );
      });
    }
    $("suggest").hidden = !list.children.length;

    // Day cards
    var ol = $("days-list");
    ol.innerHTML = "";
    var free = data.free || [];
    var fi = 0;
    p.days.forEach(function (d) {
      while (fi < free.length && free[fi] <= d.index) ol.appendChild(freeCard(data, fi++));
      ol.appendChild(dayCard(d, d.dayNum >= have));
    });
    while (fi < free.length) ol.appendChild(freeCard(data, fi++));
    drawIdeas();
    var factors = data.legs.some(function (l) {
      return l.factor >= 1.2;
    });
    $("check-foot").textContent =
      "Drive times come from OpenStreetMap and include a buffer of 3–20%" +
      (factors ? ", more on slow winding roads" : "") +
      ". Times are shown in your device's time zone.";
  }

  function dayCard(d, beyond) {
    var head = el("div", { class: "day__head" }, [
      el("i", { class: "day__swatch", style: "background:" + dayColor(d.index), "aria-hidden": "true" }),
      el("b", { text: "Day " + (d.dayNum + 1) + " · " + fmtDate(d.date) }),
      el("span", { text: (d.light && (state.windowMode || "daylight") === "daylight" ? "Light " : "") + fmtTime(d.dawn) + " – " + fmtTime(d.end) }),
    ]);
    var editing = editDay === d.index;
    var editBtn = el("button", { type: "button", class: "link-btn day__edit", text: editing ? "Done" : "Edit", "aria-expanded": editing ? "true" : "false" });
    editBtn.title = editing ? "Finish editing Day " + (d.dayNum + 1) : "Add or remove places on Day " + (d.dayNum + 1);
    editBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      editDay = editing ? null : d.index;
      ideas.open = null;
      map.closePopup();
      renderCheck();
      if (!editing) {
        highlightDay = d.index;
        styleDayLines();
        if (dayBounds(d.index)) map.fitBounds(dayBounds(d.index), { padding: [50, 50], maxZoom: 12 });
        var inp = document.querySelector(".day-edit input");
        if (inp) inp.focus();
      }
    });
    head.appendChild(editBtn);

    // Bar: driving, visiting, then free or overflow, against the day window.
    var scale = Math.max(d.window, d.used);
    // Flexible time (a stay, or the open-ended first part of a long visit) is drawn lighter.
    var bar = el("div", {
      class: "day__bar",
      role: "img",
      "aria-label": fmtDur(d.driveMs) + " driving, " + fmtDur(d.visitMs) + " at stops" + (d.flexMs ? " (" + fmtDur(d.flexMs) + " of it flexible)" : "") + ", out of " + fmtDur(d.window),
    });
    bar.appendChild(el("span", { class: "bar-drive", style: "width:" + ((d.driveMs / scale) * 100).toFixed(1) + "%" }));
    bar.appendChild(el("span", { class: "bar-visit", style: "width:" + (((d.visitMs - d.flexMs) / scale) * 100).toFixed(1) + "%" }));
    if (d.flexMs) bar.appendChild(el("span", { class: "bar-flex", style: "width:" + ((d.flexMs / scale) * 100).toFixed(1) + "%" }));
    if (d.used > d.window) {
      bar.appendChild(el("i", { class: "bar-limit", style: "left:" + ((d.window / scale) * 100).toFixed(1) + "%" }));
    }

    var rows = el("ol", { class: "day__rows" });
    d.items.forEach(function (it) {
      var time = el("span", { class: "t", text: fmtTime(it.at) });
      if (it.kind === "depart") {
        var what = el("span", { text: it.enRoute ? "Drive " + it.name : "Leave " + it.name });
        rows.appendChild(el("li", { class: "row row--depart" }, [leaveInput(d, it.at), what]));
        if (d.custom) {
          var reset = el("button", { type: "button", class: "link-btn link-btn--muted row__reset", text: "Reset" });
          reset.title = "Go back to leaving at " + fmtTime(d.dawn);
          reset.addEventListener("click", function (e) {
            e.stopPropagation();
            setLeave(d.index, null);
          });
          what.appendChild(reset);
        }
      } else if (it.kind === "drive") {
        rows.appendChild(driveRow(d, it));
      } else if (it.kind === "visit") {
        var note = fmtDur(it.dur);
        var label = it.name;
        if (it.stay === "arrive") note = (it.dur > 15 * 60000 ? "Rest of the day · " : "") + (it.nights > 1 ? it.nights + " nights" : "overnight");
        else if (it.stay === "full") {
          label = it.name + " (stay)";
          note = "All day";
        } else if (it.split === "start") note = fmtDur(it.dur) + ", more tomorrow";
        else if (it.split) label = it.name + " (continued)";
        rows.appendChild(
          el("li", { class: "row row--visit" }, [time, el("span", null, [el("span", { class: "pin pin--sm", text: String(it.stop + 1) }), el("b", { text: label }), el("em", { text: note })])])
        );
      } else if (it.kind === "meal") {
        rows.appendChild(
          el("li", { class: "row row--meal" }, [time, el("span", null, [el("b", { text: "Lunch" }), el("em", { text: fmtDur(it.dur) + " · " + it.name })])])
        );
      } else if (it.kind === "home") {
        rows.appendChild(el("li", { class: "row row--depart" }, [time, el("span", { text: "Back at " + it.name })]));
      }
    });

    var foot = d.overnight ? "Overnight " + d.overnight : d.finish === "home" ? "Home by " + fmtTime(d.finishAt) : d.finish === "end" ? "Trip ends at " + fmtTime(d.finishAt) : "";
    var kids = [head, bar, rows];
    if (d.over > 5 * 60000) kids.push(el("p", { class: "day__warn", text: "Runs " + fmtDur(d.over) + " past " + fmtTime(d.end) + "." }));
    if (beyond) kids.push(el("p", { class: "day__warn", text: "Past your return date." }));
    if (foot) kids.push(el("p", { class: "day__foot", text: foot }));
    if (editing) kids.push(dayEditPanel(d));

    var focused = highlightDay === d.index;
    var li = el(
      "li",
      { class: "day" + (beyond ? " day--beyond" : "") + (focused ? " is-focused" : "") + (editing ? " is-editing" : ""), "data-day": String(d.index), tabindex: "0", title: "Show this day on the map", "aria-pressed": focused ? "true" : "false" },
      kids
    );
    function focusDay() {
      var bounds = dayBounds(d.index);
      if (!bounds) return;
      // Round trips reuse roads, so later days can hide earlier ones. Bring this day forward.
      var on = highlightDay !== d.index;
      highlightDay = on ? d.index : null;
      document.querySelectorAll(".day").forEach(function (x) {
        x.classList.remove("is-focused");
        x.setAttribute("aria-pressed", "false");
      });
      if (on) {
        li.classList.add("is-focused");
        li.setAttribute("aria-pressed", "true");
      }
      styleDayLines();
      if (on) map.fitBounds(bounds, { padding: [50, 50], maxZoom: 12 });
    }
    li.addEventListener("click", focusDay);
    li.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        focusDay();
      }
    });
    return li;
  }

  // A travel row: the leg's mode (picked on its first part), time, distance, fare and notes.
  function driveRow(d, it) {
    var data = check.result;
    var leg = (data.modeLegs || [])[it.leg] || { mode: "drive" };
    var M = MODE[it.mode || leg.mode] || MODE.drive;
    var first = !d.items.some(function (x) {
      return x.kind === "drive" && x.leg === it.leg && x !== it && x.at < it.at;
    }) && !(it.partial && data.plan.days.some(function (o) {
      return o.index < d.index && o.items.some(function (x) {
        return x.kind === "drive" && x.leg === it.leg;
      });
    }));
    var body = el("span", { class: "travel" });
    if (first) {
      var sel = el("select", { class: "mode-pick", "aria-label": "How you get to " + it.to, title: "How you get to " + it.to });
      MODES.forEach(function (m) {
        sel.appendChild(el("option", { value: m[0], text: m[1] }));
      });
      sel.value = M.id;
      ["click", "keydown", "pointerdown"].forEach(function (ev) {
        sel.addEventListener(ev, function (e) {
          e.stopPropagation();
        });
      });
      sel.addEventListener("change", function () {
        setMode(it.leg, sel.value);
      });
      body.appendChild(sel);
    } else body.appendChild(el("span", { class: "travel__verb", text: M.verb }));
    var bits = [fmtDur(it.dur), fmtMi(it.dist)];
    if (first && leg.fare) bits.push("~" + money(leg.fare));
    body.appendChild(el("span", { text: (first && leg.estimated ? "~" : "") + bits.join(" · ") + (it.partial ? " (part of the way)" : "") }));
    var note = null;
    var mi = leg.dist / 1609.344;
    if (first) {
      if (leg.loading) note = "Working out the " + M.verb.toLowerCase() + " route…";
      else if (M.id === "flight" && mi < 150) note = "Short for a flight: getting through airports usually takes longer than driving.";
      else if (M.id === "walk" && mi > 20) note = "That's a long walk: about " + fmtDur(leg.dur * 1000) + " on foot.";
      else if (M.id === "bike" && mi > 80) note = "A big ride: about " + fmtDur(leg.dur * 1000) + " in the saddle.";
      else if (M.id === "bus" || M.id === "train") note = "Estimate. Check that a " + M.verb.toLowerCase() + " runs here and when.";
      else if (M.id === "ferry" || M.id === "carferry") note = "Estimate from a straight crossing. Check the ferry schedule.";
      else if (M.id === "rideshare" || M.id === "taxi") note = "Estimated fare" + (Math.ceil((logi().travelers || 1) / 4) > 1 ? " for " + Math.ceil((logi().travelers || 1) / 4) + " cars" : "") + "; surge pricing can change it.";
      else if (M.id === "flight") note = "Includes ~2¾ hr for getting to the airport, security and boarding. Fare is a rough economy estimate.";
    }
    var kids = [el("span", { class: "t" }), el("span", { class: "travel-wrap" }, [body])];
    if (note || (first && M.id !== "drive" && !M.osrm)) {
      var line = el("span", { class: "travel__note" }, [note || ""]);
      if (first && M.id !== "drive" && M.id !== "rideshare" && M.id !== "taxi" && M.id !== "carferry") {
        var a = el("a", { href: directionsLink(it.leg, M.id), target: "_blank", rel: "noopener", text: M.id === "flight" ? "Find flights ↗" : M.osrm ? "Directions ↗" : "Schedules ↗" });
        a.addEventListener("click", function (e) {
          e.stopPropagation();
        });
        line.appendChild(document.createTextNode(" "));
        line.appendChild(a);
      }
      kids[1].appendChild(line);
    }
    return el("li", { class: "row row--drive row--" + M.id }, kids);
  }

  /* ------------------------------------------------------ editing a day */
  var editDay = null; // driving-day index being edited on the route check
  var pendingGroup = null; // a free day just got its first stop: open that day for editing once planned
  function editDayNum() {
    var d = check.result && check.result.plan && check.result.plan.days[editDay];
    return d ? d.dayNum + 1 : editDay + 1;
  }
  // Stops visited on a driving day, in order (a long visit carried over counts on both days).
  function dayStops(d) {
    var ks = [];
    d.items.forEach(function (it) {
      if (it.kind === "visit" && ks.indexOf(it.stop) < 0) ks.push(it.stop);
    });
    return ks;
  }
  function addPlace(p) {
    if (state.view === "check" && editDay != null) return addToDay(p, editDay);
    if (state.view === "check" && ideas.open) return addToFree(p, ideas.open.j);
    return addStop(p, { keepView: true });
  }
  // The calendar number (1-based) of the free day being planned.
  function freeDayNum() {
    var data = check.result;
    var j = ideas.open && ideas.open.j;
    if (!data || !data.free || j == null || data.free[j] == null) return null;
    return data.free[j] + j + 1;
  }
  // Plan a free day: the place becomes a stop with a day of its own, the free day is used up,
  // and the new day opens for editing so more places can join it.
  function addToFree(p, j) {
    var data = check.result;
    if (check.loading || !data || !data.plan || data.key !== tripKey() || !data.free || data.free[j] == null) {
      toast("One moment, still re-planning…");
      return false;
    }
    var place = freePlace(data, data.free[j]);
    var stop = {};
    Object.keys(p).forEach(function (k) {
      stop[k] = p[k];
    });
    stop.day = "free-" + uid();
    var at = data.free.slice();
    var pos = at.splice(j, 1)[0];
    var before = state.freeAt;
    // Later free days move past the new driving day.
    state.freeAt = at.map(function (n) {
      return n > pos ? n + 1 : n;
    });
    ideas.open = null;
    if (!addStop(stop, { keepView: true, at: place.insert })) {
      state.freeAt = before;
      return false;
    }
    pendingGroup = stop.day;
    runCheck();
    return true;
  }

  // Take a driving day's own stops off the trip. Stops that carry on into another day stay;
  // a two-night stay loses one night. Returns the names removed (null if nothing could go,
  // {all: true} if it would take every stop, which leaves no trip to plan).
  function clearDay(d) {
    var data = check.result;
    var ks = dayStops(d);
    if (!ks.length) return null;
    var keep = state.stops.filter(function (s, k) {
      return ks.indexOf(k) < 0 || s.nights > 1;
    });
    if (!keep.length) return { all: true, removed: [], trimmed: [] };
    var drop = {};
    var removed = [];
    var trimmed = [];
    ks.forEach(function (k) {
      var st = state.stops[k];
      var elsewhere = data.plan.days.some(function (o) {
        return o !== d && dayStops(o).indexOf(k) >= 0;
      });
      if (st.nights > 1) {
        st.dur = "n" + (st.nights - 1);
        applyDur(st);
        trimmed.push(st.name);
      } else if (!elsewhere || !st.nights) {
        drop[st.id] = true;
        removed.push(st.name);
      }
    });
    state.stops = state.stops.filter(function (s) {
      return !drop[s.id];
    });
    // Per-day leave times follow their days down by one.
    var leave = {};
    Object.keys(state.leaveAt || {}).forEach(function (key) {
      var n = +key;
      if (n < d.index) leave[n] = state.leaveAt[key];
      else if (n > d.index) leave[n - 1] = state.leaveAt[key];
    });
    state.leaveAt = leave;
    return { removed: removed, trimmed: trimmed };
  }
  function clearedText(r) {
    var bits = [];
    if (r.removed.length) bits.push("removed " + r.removed.join(", "));
    if (r.trimmed.length) bits.push("one night fewer at " + r.trimmed.join(", "));
    return bits.length ? " (" + bits.join("; ") + ")" : "";
  }
  function cardCount(data) {
    return data.plan.daysUsed + (data.free || []).length;
  }

  // Delete a driving day: its stops go and the trip is a day shorter.
  function deleteDay(d) {
    var data = check.result;
    var label = "Day " + (d.dayNum + 1);
    var cards = cardCount(data);
    var r = clearDay(d);
    if (!r || r.all) {
      toast(r ? label + " has every stop on the trip, so deleting it leaves nothing to plan." : label + " is all travel. Remove a stop on another day to shorten the trip.");
      return;
    }
    state.freeAt = (data.free || []).map(function (n) {
      return n > d.index ? n - 1 : n;
    });
    state.days = Math.max(1, Math.min(state.days, cards - 1));
    editDay = null;
    map.closePopup();
    commit();
    runCheck();
    toast("Deleted " + label + clearedText(r));
  }
  // Delete a free day: the trip is a day shorter.
  function deleteFree(data, j) {
    var free = data.free.slice();
    free.splice(j, 1);
    state.freeAt = free;
    state.days = Math.max(1, Math.min(state.days, cardCount(data) - 1));
    ideas.open = null;
    map.closePopup();
    commit();
    plan(check.result);
    toast("Free day deleted. The trip is " + plural(state.days, "day") + " now.");
  }
  // Put a new stop on a given day: before that day's overnight stay, otherwise after its last stop.
  // The day's stops share a group so the scheduler keeps them together on one day.
  function addToDay(p, i) {
    var data = check.result;
    if (check.loading || !data || !data.plan || data.key !== tripKey()) {
      toast("One moment, still re-planning…");
      return false;
    }
    var d = data.plan.days[i];
    if (!d) return false;
    var ks = dayStops(d);
    var at = null;
    d.items.forEach(function (it) {
      if (it.kind === "visit" && it.stay === "arrive" && at == null) at = it.stop;
    });
    if (at == null && ks.length) at = Math.max.apply(null, ks) + 1;
    if (at == null) {
      var drives = d.items.filter(function (it) {
        return it.kind === "drive";
      });
      at = drives.length ? Math.min(drives[drives.length - 1].leg, state.stops.length) : state.stops.length;
    }
    var group = null;
    ks.forEach(function (k) {
      if (state.stops[k].day && !group) group = state.stops[k].day;
    });
    group = group || "day-" + uid();
    ks.forEach(function (k) {
      var st = state.stops[k];
      if (!st.nights && !st.day) st.day = group;
    });
    var q = {};
    Object.keys(p).forEach(function (k) {
      q[k] = p[k];
    });
    q.day = group;
    var ok = addStop(q, { keepView: true, at: at });
    if (ok) runCheck();
    return ok;
  }
  // Free up a day without changing the trip's length. With a spare day, it moves here and this
  // day's plan slides to the next day. Without one, this day's own stops come off the trip.
  function makeFree(d) {
    var data = check.result;
    var free = (data.free || []).slice();
    var label = "Day " + (d.dayNum + 1);
    editDay = null;
    map.closePopup();
    if (free.length) {
      free.pop();
      free.push(d.index);
      state.freeAt = free.sort(numeric);
      commit();
      plan(check.result);
      toast(label + " is free now. Its plan moved to the next day.");
      return;
    }
    var r = clearDay(d);
    if (!r || r.all) {
      toast(r ? label + " has every stop on the trip. Add a day instead, or move stops to other days." : label + " is all travel, so it can't be a free day.");
      renderCheck();
      return;
    }
    state.freeAt = free
      .map(function (n) {
        return n > d.index ? n - 1 : n;
      })
      .concat([d.index])
      .sort(numeric);
    commit();
    runCheck();
    toast(label + " is free now" + clearedText(r) + ".");
  }
  function dayEditPanel(d) {
    var panel = el("div", { class: "day-edit" });
    ["click", "keydown", "pointerdown"].forEach(function (ev) {
      panel.addEventListener(ev, function (e) {
        e.stopPropagation();
      });
    });
    var label = "Day " + (d.dayNum + 1);
    var input = el("input", {
      id: "day-edit-input",
      class: "input",
      type: "search",
      placeholder: "Add a place to " + label,
      autocomplete: "off",
      role: "combobox",
      "aria-expanded": "false",
      "aria-controls": "day-edit-results",
      "aria-autocomplete": "list",
    });
    var list = el("ul", { class: "results", id: "day-edit-results", role: "listbox", hidden: "" });
    Autocomplete(input, list, function (pl) {
      addToDay(pl, d.index);
    });
    panel.appendChild(el("div", { class: "search" }, [input, list]));
    panel.appendChild(el("p", { class: "hint" }, ["Or click the map to see what's near a spot and add it to " + label + "."]));

    var ks = dayStops(d);
    if (ks.length) {
      var chips = el("ul", { class: "day-edit__stops", "aria-label": "Stops on " + label });
      ks.forEach(function (k) {
        var st = state.stops[k];
        var x = el("button", { type: "button", class: "icon-btn", "aria-label": "Remove " + st.name + " from the trip", title: "Remove " + st.name });
        x.innerHTML = ICON_X;
        x.addEventListener("click", function () {
          removeStop(st.id);
          runCheck();
          toast("Removed " + st.name);
        });
        chips.appendChild(el("li", null, [el("span", { class: "pin pin--sm", text: String(k + 1) }), el("span", { text: st.name }), x]));
      });
      panel.appendChild(chips);
    }
    var spare = (check.result.free || []).length > 0;
    var freeBtn = el("button", { type: "button", class: "btn-secondary btn-sm", text: "Make " + label + " a free day" });
    freeBtn.title = spare ? "A spare day moves here; this day's plan moves to the next day." : "Takes this day's stops off the trip. The trip stays " + plural(state.days, "day") + ".";
    freeBtn.disabled = !ks.length && !spare;
    freeBtn.addEventListener("click", function () {
      makeFree(d);
    });
    var delBtn = el("button", { type: "button", class: "btn-secondary btn-sm btn-danger", text: "Delete " + label });
    delBtn.title = ks.length ? "Takes this day's stops off the trip and makes the trip a day shorter." : "This day is all travel. Remove a stop on another day to shorten the trip.";
    delBtn.disabled = !ks.length;
    delBtn.addEventListener("click", function () {
      if (delBtn.dataset.confirm !== "1") {
        delBtn.dataset.confirm = "1";
        delBtn.textContent = "Click again to delete";
        setTimeout(function () {
          delBtn.dataset.confirm = "";
          delBtn.textContent = "Delete " + label;
        }, 3000);
        return;
      }
      deleteDay(d);
    });
    var done = el("button", { type: "button", class: "link-btn", text: "Done" });
    done.addEventListener("click", function () {
      editDay = null;
      map.closePopup();
      renderCheck();
    });
    panel.appendChild(el("div", { class: "day-edit__actions" }, [el("span", { class: "day-edit__btns" }, [freeBtn, delBtn]), done]));
    panel.appendChild(
      el("p", {
        class: "hint",
        text: spare
          ? "Free day: a spare day moves here and this plan shifts a day later. Delete: its stops come off and the trip gets a day shorter."
          : ks.length
          ? "Free day: its stops come off, the trip stays " + plural(state.days, "day") + ". Delete: its stops come off and the trip gets a day shorter."
          : "This day is all travel, so it can't be cleared. Remove a stop on another day instead.",
      })
    );
    return panel;
  }

  /* ------------------------------------------------- leave time per day */
  function hhmm(d) {
    return pad(d.getHours()) + ":" + pad(d.getMinutes());
  }
  function setLeave(i, value) {
    state.leaveAt = state.leaveAt || {};
    if (value) state.leaveAt[i] = value;
    else delete state.leaveAt[i];
    save();
    if (check.result) plan(check.result);
  }
  function leaveInput(d, at) {
    var inp = el("input", { type: "time", class: "time-input", step: "300", value: hhmm(at), "aria-label": "Day " + (d.dayNum + 1) + " leave time" });
    if (d.custom) inp.classList.add("is-custom");
    inp.title = "Change when you leave on Day " + (d.dayNum + 1);
    // Typing in the time shouldn't toggle the day's map highlight.
    ["click", "keydown", "pointerdown"].forEach(function (ev) {
      inp.addEventListener(ev, function (e) {
        e.stopPropagation();
      });
    });
    inp.addEventListener("change", function () {
      if (!inp.value) return setLeave(d.index, null);
      if (inp.value === hhmm(d.dawn) && !d.custom) return;
      setLeave(d.index, inp.value);
    });
    return inp;
  }

  /* -------------------------------------------------------- free days */
  var ICON_GRIP = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="9" cy="6" r="1.6"/><circle cx="15" cy="6" r="1.6"/><circle cx="9" cy="12" r="1.6"/><circle cx="15" cy="12" r="1.6"/><circle cx="9" cy="18" r="1.6"/><circle cx="15" cy="18" r="1.6"/></svg>';
  var ideas = { open: null, cache: {}, req: 0 }; // open: {pos, j}

  // Where you are on a free day sitting after `pos` driving days.
  function freePlace(data, pos) {
    var p = data.plan;
    var used = p.daysUsed;
    var start = { name: state.start.name, lat: state.start.lat, lon: state.start.lon };
    var geoms = data.geoms || data.legGeoms || [];
    if (pos === 0) {
      return { label: "before you leave", near: start.name, where: "home", center: start, route: geoms[0], routeWord: "on the way out", insert: 0 };
    }
    if (pos >= used) {
      if (state.roundTrip) {
        return { label: "after you're home", near: start.name, where: "home", center: start, route: geoms[geoms.length - 1], routeWord: "on the drive home", insert: state.stops.length };
      }
      var last = state.stops[state.stops.length - 1];
      return { label: "at the end of the trip", near: last.name, where: last.name, center: last, route: geoms[geoms.length - 1], routeWord: "on the last drive", insert: state.stops.length };
    }
    var day = p.days[pos - 1];
    var night = day.night || start;
    var insert = 0;
    day.items.forEach(function (it) {
      if (it.kind === "visit") insert = it.stop + 1;
    });
    if (night.leg != null) {
      var pt = pointAlong(geoms[night.leg], night.frac) || start;
      return { label: "on the way to " + night.name, near: night.name, where: "your stop on the way to " + night.name, center: pt, insert: night.leg };
    }
    return { label: "in " + night.name, near: night.name, where: night.name, center: night, insert: insert };
  }

  function lineKm(coords) {
    var out = [0];
    for (var i = 1; i < coords.length; i++) {
      out.push(out[i - 1] + haversineKm({ lat: coords[i - 1][1], lon: coords[i - 1][0] }, { lat: coords[i][1], lon: coords[i][0] }));
    }
    return out;
  }
  function pointAlong(coords, frac) {
    if (!coords || !coords.length) return null;
    var km = lineKm(coords);
    var want = km[km.length - 1] * Math.max(0, Math.min(1, frac));
    for (var i = 1; i < coords.length; i++) {
      if (km[i] >= want) return { lat: coords[i][1], lon: coords[i][0] };
    }
    var c = coords[coords.length - 1];
    return { lat: c[1], lon: c[0] };
  }
  // A few evenly spaced points along a drive, skipping the ends (the ends get their own search).
  function samplesAlong(coords, max) {
    if (!coords || coords.length < 2) return [];
    var km = lineKm(coords);
    var total = km[km.length - 1];
    var n = Math.min(max, Math.floor(total / 15));
    var out = [];
    for (var k = 1; k <= n; k++) out.push(pointAlong(coords, k / (n + 1)));
    return out;
  }
  // The center plus a ring, since one Wikipedia search only reaches 10 km.
  function ringAround(c, km) {
    var out = [{ lat: c.lat, lon: c.lon }];
    for (var a = 0; a < 6; a++) {
      var t = (a * Math.PI) / 3;
      out.push({ lat: c.lat + (km / 111) * Math.cos(t), lon: c.lon + (km / (111 * Math.cos((c.lat * Math.PI) / 180))) * Math.sin(t) });
    }
    return out;
  }

  function moveFree(data, j, pos) {
    var at = data.free.slice();
    if (at[j] === pos) return;
    at[j] = pos;
    state.freeAt = at.sort(numeric);
    ideas.open = null;
    save();
    plan(check.result);
    toast("Free day moved");
  }

  function freeCard(data, j) {
    var pos = data.free[j];
    var used = data.plan.daysUsed;
    var num = pos + j; // driving days and free days before this one
    var date = TripCore.addDays(parseISO(state.startDate), num);
    var place = freePlace(data, pos);
    var isOpen = ideas.open && ideas.open.pos === pos && ideas.open.j === j;

    var grip = el("button", { type: "button", class: "grip", "aria-label": "Drag to move this free day", title: "Drag to move this free day" });
    grip.innerHTML = ICON_GRIP;
    var head = el("div", { class: "day__head day__head--free" }, [
      grip,
      el("b", { text: "Day " + (num + 1) + " · " + fmtDate(date) }),
      el("span", { text: "Free day" }),
    ]);
    var earlier = iconBtn(ICON_UP, "Move this free day earlier", function () {
      moveFree(data, j, pos - 1);
    }, pos === 0);
    var later = iconBtn(ICON_DOWN, "Move this free day later", function () {
      moveFree(data, j, pos + 1);
    }, pos >= used);
    var planBtn = el("button", { type: "button", class: "link-btn plan-it", text: isOpen ? "Hide ideas" : "Plan it", "aria-expanded": isOpen ? "true" : "false" });
    planBtn.addEventListener("click", function () {
      ideas.open = isOpen ? null : { pos: pos, j: j };
      editDay = null;
      map.closePopup();
      renderCheck();
    });
    var del = iconBtn(ICON_X, "Delete this free day (the trip gets a day shorter)", function () {
      deleteFree(data, j);
    });
    var line = el("div", { class: "free__line" }, [
      el("span", { class: "free__where", text: cap(place.label) }),
      el("span", { class: "free__actions" }, [planBtn, earlier, later, del]),
    ]);
    var kids = [head, line];
    if (isOpen) kids.push(ideaPanel(data, j, place));
    var li = el("li", { class: "day day--free" + (isOpen ? " is-open" : ""), "data-free": String(j) }, kids);
    grip.addEventListener("pointerdown", function (e) {
      startDrag(e, li, data, j);
    });
    grip.addEventListener("keydown", function (e) {
      if (e.key === "ArrowUp" && pos > 0) moveFree(data, j, pos - 1);
      else if (e.key === "ArrowDown" && pos < used) moveFree(data, j, pos + 1);
      else return;
      e.preventDefault();
      var g = document.querySelector('.day--free[data-free] .grip');
      if (g) g.focus();
    });
    return li;
  }
  function cap(t) {
    return t.charAt(0).toUpperCase() + t.slice(1);
  }

  // Pointer drag (mouse and touch). The free day lands between the driving days nearest the pointer.
  function startDrag(e, li, data, j) {
    if (e.button !== 0) return;
    e.preventDefault();
    var grip = e.currentTarget;
    var ol = $("days-list");
    var scroller = $("panel-scroll");
    var cards = Array.prototype.slice.call(ol.querySelectorAll(".day[data-day]"));
    var marker = el("li", { class: "day-drop", "aria-hidden": "true" });
    var ghost = el("div", { class: "drag-ghost", text: "Free day" });
    var target = data.free[j];
    var moved = false;
    var x0 = e.clientX;
    var y0 = e.clientY;
    try {
      grip.setPointerCapture(e.pointerId);
    } catch (err) {
      /* capture is a nicety; dragging still works without it */
    }
    function place(ev) {
      if (!moved && Math.abs(ev.clientY - y0) + Math.abs(ev.clientX - x0) < 4) return;
      if (!moved) {
        moved = true;
        li.classList.add("is-dragging");
        document.body.appendChild(ghost);
        document.body.classList.add("is-dragging");
      }
      ghost.style.left = ev.clientX + 12 + "px";
      ghost.style.top = ev.clientY - 14 + "px";
      var box = scroller.getBoundingClientRect();
      if (ev.clientY < box.top + 40) scroller.scrollTop -= 12;
      else if (ev.clientY > box.bottom - 40) scroller.scrollTop += 12;
      var pos = 0;
      cards.forEach(function (c) {
        var r = c.getBoundingClientRect();
        if (ev.clientY > r.top + r.height / 2) pos++;
      });
      target = pos;
      if (pos < cards.length) ol.insertBefore(marker, cards[pos]);
      else ol.appendChild(marker);
    }
    function done(ev) {
      grip.removeEventListener("pointermove", place);
      grip.removeEventListener("pointerup", done);
      grip.removeEventListener("pointercancel", done);
      li.classList.remove("is-dragging");
      document.body.classList.remove("is-dragging");
      if (ghost.parentNode) ghost.parentNode.removeChild(ghost);
      if (marker.parentNode) marker.parentNode.removeChild(marker);
      if (moved && ev.type === "pointerup") moveFree(data, j, target);
    }
    grip.addEventListener("pointermove", place);
    grip.addEventListener("pointerup", done);
    grip.addEventListener("pointercancel", done);
  }

  /* --------------------------------------------- free day: activity ideas */
  // Wikipedia: free, no key, CORS via origin=*. Ranked by how many people read each article.
  var WIKI = "https://en.wikipedia.org/w/api.php?action=query&format=json&formatversion=2&origin=*";
  var IDEA_SKIP = /\b(unincorporated|census|community|city in|town in|village in|county|school|district|railway|railroad|station|highway|route|road|street|company|airport|church|neighbou?rhood|hospital|cemetery|post office|house(?! museum)|university|college|stadium|arena|shopping|mall|office|hotel|apartment|radio|television|newspaper|album|film|song|band|politician|electoral|census-designated|ghost town|former|suburbs?|region|metropolitan|area of)\b/i;
  var IDEA_KINDS = [
    [/waterfall|\bfalls\b/i, "waterfall", "Waterfall", 1],
    [/national park|state park|provincial park|national monument|recreation area/i, "national_park", "Park", 1],
    [/zoo|aquarium|wildlife park|theme park|amusement park|water park/i, "zoo", "Attraction", 0.95],
    [/canyon|gorge|cave|hot spring|glacier|\barch\b|rock formation|viewpoint|overlook|scenic/i, "viewpoint", "Scenic spot", 0.95],
    [/museum|gallery|science center|heritage cent/i, "museum", "Museum", 0.9],
    [/\btrail\b|hiking/i, "trailhead", "Trail", 0.9],
    [/\bpark\b|garden|arboretum|botanical/i, "park", "Park", 0.85],
    [/\blake\b|reservoir/i, "lake", "Lake", 0.85],
    [/beach|\bspit\b|\bcape\b|headland|\bcove\b/i, "beach", "Beach", 0.85],
    [/wilderness|national forest|nature reserve|wildlife refuge|preserve/i, "protected_area", "Nature area", 0.8],
    [/mountain|\bpeak\b|volcano|summit|\bbutte\b/i, "peak", "Mountain", 0.75],
    [/ski (area|resort)|resort|winery|vineyard|brewery|market|tourist attraction|attraction|observatory|lighthouse|castle|\bfort\b|landmark|theat(er|re)/i, "attraction", "Attraction", 0.8],
    [/historic|monument|memorial|bridge|\bdam\b|hatchery/i, "attraction", "Landmark", 0.65],
    [/river|creek|ridge|\bpass\b|island|\bbay\b|sound/i, "water", "Nature", 0.5],
  ];
  function ideaKind(desc) {
    if (!desc || IDEA_SKIP.test(desc)) return null;
    for (var i = 0; i < IDEA_KINDS.length; i++) if (IDEA_KINDS[i][0].test(desc)) return IDEA_KINDS[i];
    return null;
  }
  function wiki(params) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, 12000);
    var qs = Object.keys(params)
      .map(function (k) {
        return "&" + k + "=" + encodeURIComponent(params[k]);
      })
      .join("");
    return fetch(WIKI + qs, { signal: ctrl.signal }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }
  // Page details for up to 50 pages, following continuation: page views come back a few pages per round.
  function wikiDetails(ids, prop) {
    var pages = {};
    function round(cont, n) {
      var params = { pageids: ids.join("|"), prop: prop, piprop: "thumbnail", pithumbsize: "120", pilimit: "50", pvipdays: "30" };
      Object.keys(cont || {}).forEach(function (k) {
        params[k] = cont[k];
      });
      return wiki(params).then(function (d) {
        ((d.query && d.query.pages) || []).forEach(function (pg) {
          var cur = pages[pg.pageid] || (pages[pg.pageid] = { views: 0 });
          if (pg.description) cur.description = pg.description;
          if (pg.thumbnail) cur.thumb = pg.thumbnail.source;
          if (pg.pageviews) {
            var v = 0;
            Object.keys(pg.pageviews).forEach(function (day) {
              v += pg.pageviews[day] || 0;
            });
            cur.views = Math.max(cur.views, v);
          }
        });
        if (d.continue && n < 6) return round(d.continue, n + 1);
        return pages;
      });
    }
    return round(null, 0);
  }

  function findIdeas(place) {
    var points = ringAround(place.center, 14).map(function (pt) {
      pt.home = true;
      return pt;
    });
    if (place.route) points = points.concat(samplesAlong(place.route, 8));
    var reach = place.route ? 25 : 30; // km from the nearest search point
    return Promise.all(
      points.map(function (pt) {
        return wiki({ list: "geosearch", gscoord: pt.lat.toFixed(5) + "|" + pt.lon.toFixed(5), gsradius: "10000", gslimit: "50" }).catch(function () {
          return null;
        });
      })
    )
      .then(function (results) {
        if (!results.some(Boolean)) throw new Error("offline");
        var byId = {};
        results.forEach(function (r) {
          ((r && r.query && r.query.geosearch) || []).forEach(function (g) {
            // Skip "Town, State" pages and obvious infrastructure by title.
            if (byId[g.pageid] || /,\s[A-Z][\w.]+( [A-Z]\w+)?$/.test(g.title) || /\b(station|school|district|interchange|exit)\b/i.test(g.title)) return;
            byId[g.pageid] = { id: g.pageid, title: g.title, lat: g.lat, lon: g.lon };
          });
        });
        var cands = Object.keys(byId).map(function (k) {
          var c = byId[k];
          var best = Infinity;
          var onRoute = false;
          points.forEach(function (pt) {
            var km = haversineKm(pt, c);
            if (km < best) {
              best = km;
              onRoute = !pt.home;
            }
          });
          c.km = haversineKm(place.center, c);
          c.reach = best;
          c.onRoute = onRoute;
          return c;
        });
        cands = cands.filter(function (c) {
          return c.reach <= reach;
        });
        cands.sort(function (a, b) {
          return a.reach - b.reach;
        });
        // Two passes: descriptions to keep only things worth doing, then views and photos for those.
        return detailsFor(cands.slice(0, 500), "description").then(function (info) {
          var keep = [];
          cands.forEach(function (c) {
            var kind = ideaKind((info[c.id] || {}).description);
            if (!kind) return;
            c.description = info[c.id].description;
            c.type = kind[1];
            c.kind = kind[2];
            c.weight = kind[3];
            keep.push(c);
          });
          return detailsFor(keep.slice(0, 100), "pageimages|pageviews").then(function (more) {
            return keep.slice(0, 100).map(function (c) {
              var d = more[c.id] || {};
              c.thumb = d.thumb;
              c.views = d.views || 0;
              return c;
            });
          });
        });
      })
      .then(function (cands) {
        cands.forEach(function (c) {
          c.score = Math.log(c.views + 20) * c.weight - c.reach / 15;
        });
        cands.sort(function (a, b) {
          return b.score - a.score;
        });
        // With a drive to search too, keep a mix: the best near the place and the best along the way.
        var near = cands.filter(function (c) {
          return !c.onRoute;
        });
        var along = cands.filter(function (c) {
          return c.onRoute;
        });
        var nAlong = Math.min(along.length, Math.max(4, 8 - near.length));
        return near
          .slice(0, 8 - nAlong)
          .concat(along.slice(0, nAlong))
          .sort(function (a, b) {
            return b.score - a.score;
          });
      });
  }
  // wikiDetails in batches of 50 (the API's limit), merged into one {pageid: info} map.
  function detailsFor(cands, prop) {
    var batches = [];
    for (var i = 0; i < cands.length; i += 50) {
      batches.push(
        wikiDetails(
          cands.slice(i, i + 50).map(function (c) {
            return c.id;
          }),
          prop
        )
      );
    }
    return Promise.all(batches).then(function (all) {
      var info = {};
      all.forEach(function (b) {
        Object.keys(b).forEach(function (k) {
          info[k] = b[k];
        });
      });
      return info;
    });
  }

  var ideaLayer = L.layerGroup().addTo(map);
  var ideaDots = {};
  function drawIdeas() {
    ideaLayer.clearLayers();
    ideaDots = {};
    var open = ideas.open;
    var entry = open && ideas.cache[open.key];
    if (!entry || !entry.items || state.view !== "check") return;
    entry.items.forEach(function (it) {
      ideaDots[it.id] = L.circleMarker([it.lat, it.lon], { radius: 6, color: "#fff", weight: 1.5, fillColor: "#16181d", fillOpacity: 0.9, bubblingMouseEvents: false })
        .bindTooltip(it.title)
        .addTo(ideaLayer);
    });
  }

  function ideaPanel(data, j, place) {
    var key = place.center.lat.toFixed(3) + "," + place.center.lon.toFixed(3) + (place.route ? ":r" : "");
    ideas.open.key = key;
    var box = el("div", { class: "ideas" });
    var entry = ideas.cache[key];
    if (!entry) {
      entry = ideas.cache[key] = { status: "loading" };
      var req = ++ideas.req;
      findIdeas(place)
        .then(function (items) {
          entry.status = "done";
          entry.items = items;
        })
        .catch(function () {
          entry.status = "error";
        })
        .then(function () {
          if (req !== ideas.req || !ideas.open || ideas.open.key !== key) return;
          renderCheck();
          var b = L.latLngBounds([[place.center.lat, place.center.lon]]);
          (entry.items || []).forEach(function (it) {
            b.extend([it.lat, it.lon]);
          });
          if (entry.items && entry.items.length) map.fitBounds(b, { padding: [50, 50], maxZoom: 11 });
        });
    }
    if (entry.status === "loading") {
      box.appendChild(el("p", { class: "ideas__msg" }, [el("span", { class: "spinner", "aria-hidden": "true" }), "Finding popular things to do near " + place.near + "…"]));
      return box;
    }
    if (entry.status === "error") {
      var retry = el("button", { type: "button", class: "link-btn", text: "Try again" });
      retry.addEventListener("click", function () {
        delete ideas.cache[key];
        renderCheck();
      });
      box.appendChild(el("p", { class: "ideas__msg" }, ["Couldn't load ideas right now. ", retry]));
      return box;
    }
    var items = entry.items || [];
    if (!items.length) {
      box.appendChild(el("p", { class: "ideas__msg", text: "No well-known spots listed near " + place.near + ". Click the map to add your own." }));
      return box;
    }
    var list = el("ul", { class: "ideas__list" });
    items.forEach(function (it) {
      var already = !!findDuplicate({ lat: it.lat, lon: it.lon });
      var add = el("button", { type: "button", class: "add-btn", text: already ? "Added" : "+ Add" });
      add.disabled = already;
      add.addEventListener("click", function () {
        // It takes this free day: its own day, rather than being squeezed into a neighbouring one.
        addToFree({ name: it.title.replace(/\s\(.*\)$/, ""), sub: it.kind + " · near " + place.near, lat: it.lat, lon: it.lon, type: it.type }, j);
      });
      var where = it.onRoute ? place.routeWord : it.km < 0.5 ? "in " + place.near : fmtDist(it.km) + " from " + place.near;
      var thumb = it.thumb ? el("img", { class: "ideas__img", src: it.thumb, alt: "", loading: "lazy", referrerpolicy: "no-referrer" }) : el("span", { class: "ideas__img ideas__img--none", "aria-hidden": "true" });
      var link = el("a", { href: "https://en.wikipedia.org/?curid=" + it.id, target: "_blank", rel: "noopener", text: it.title });
      var li = el("li", { class: "ideas__item" }, [thumb, el("div", { class: "ideas__text" }, [link, el("span", { text: it.kind + " · " + where })]), add]);
      li.addEventListener("mouseenter", function () {
        var dot = ideaDots[it.id];
        if (dot) dot.setStyle({ fillColor: accentColor(), radius: 9 }).bringToFront();
      });
      li.addEventListener("mouseleave", function () {
        var dot = ideaDots[it.id];
        if (dot) dot.setStyle({ fillColor: "#16181d", radius: 6 });
      });
      list.appendChild(li);
    });
    box.appendChild(list);
    box.appendChild(el("p", { class: "ideas__note", text: "Most-read Wikipedia articles nearby. Or click anywhere on the map to add your own spot to this day. Adding one makes it a stop and re-plans the trip." }));
    return box;
  }

  /* ------------------------------------------------------ step 3: logistics */
  var STAY_TYPES = [
    ["hotel", "Hotels", ["tourism:hotel"]],
    ["motel", "Motels", ["tourism:motel"]],
    ["guest_house", "B&Bs & inns", ["tourism:guest_house"]],
    ["rental", "Cabins & rentals", ["tourism:chalet", "tourism:apartment"]],
    ["hostel", "Hostels", ["tourism:hostel"]],
    ["camp", "Camping", ["tourism:camp_site", "tourism:caravan_site"]],
  ];
  var STAY_LABEL = { hotel: "Hotel", motel: "Motel", guest_house: "B&B / inn", chalet: "Cabin", apartment: "Rental", hostel: "Hostel", camp_site: "Campground", caravan_site: "RV park" };
  var DIETS = [["halal", "Halal"], ["vegetarian", "Vegetarian"], ["vegan", "Vegan"], ["kosher", "Kosher"], ["gluten", "Gluten-free"], ["noalcohol", "No alcohol or bars"]];
  var DIET_QUERY = { halal: "halal", vegetarian: "vegetarian", vegan: "vegan", kosher: "kosher", gluten: "gluten free" };
  var BOOZE = /\b(bar|pub|tavern|saloon|brew(ery|ing|pub|house)?|taproom|tap ?house|winery|wine|cocktails?|lounge|beer|biergarten|distillery|cidery)\b/i;
  var FOOD_LABEL = { restaurant: "Restaurant", cafe: "Cafe", fast_food: "Quick bite", food_court: "Food court", bakery: "Bakery", supermarket: "Grocery", convenience: "Convenience store", deli: "Deli", marketplace: "Market" };
  var FOOD_OK = /^(restaurant|cafe|fast_food|food_court|bakery|supermarket|convenience|deli|marketplace|butcher|greengrocer|ice_cream)$/;
  var ICON_BED = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18V7M3 13h18v5M21 13a3 3 0 0 0-3-3h-7v3"/><circle cx="7" cy="11" r="1.6"/></svg>';
  var ICON_FORK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 3v8M4 3v5a3 3 0 0 0 6 0V3M7 11v10M17 3c-2 2-3 4-3 7h3v11"/></svg>';

  // Logistics settings live in the trip state; fill in defaults for trips saved before step 3.
  function logi() {
    var l = state.logi || (state.logi = {});
    if (!l.travelers) l.travelers = 2;
    if (!l.car) l.car = { mode: "own", mpg: 30, fuel: "regular", rate: 65 };
    if (!l.car.fuel) l.car.fuel = "regular";
    if (!l.stay) l.stay = { cap: null, types: { hotel: true, motel: true, guest_house: true, rental: true }, picks: {} };
    if (!l.food) l.food = { diet: {}, perDay: null, lunch: 0, picks: {} };
    if (!l.v2) {
      // v1 filled in $40/person/day by default; it's optional now, estimated from meals when empty.
      if (l.food.perDay === 40) l.food.perDay = null;
      l.extras = l.extras || [];
      if (l.fees) l.extras.push({ id: uid(), label: "Fees & tickets", amount: l.fees });
      delete l.fees;
      l.v2 = true;
    }
    if (!l.v3) {
      // v2 filled in a $150 nightly cap by default; it's optional now.
      if (l.stay.cap === 150 || l.stay.cap === 0) l.stay.cap = null;
      l.v3 = true;
    }
    if (!l.extras) l.extras = [];
    return l;
  }
  var logiUI = { open: null, cache: {}, results: [], dots: [], sort: { stay: "cheap", food: "near" } };

  /* Typical prices. There's no free source of live rates or reviews, so these are rough,
     labeled estimates: by kind of place, a few chain names, and the start state's cost level. */
  var STATES = ["Alabama", "Alaska", "Arizona", "Arkansas", "California", "Colorado", "Connecticut", "Delaware", "Florida", "Georgia", "Hawaii", "Idaho", "Illinois", "Indiana", "Iowa", "Kansas", "Kentucky", "Louisiana", "Maine", "Maryland", "Massachusetts", "Michigan", "Minnesota", "Mississippi", "Missouri", "Montana", "Nebraska", "Nevada", "New Hampshire", "New Jersey", "New Mexico", "New York", "North Carolina", "North Dakota", "Ohio", "Oklahoma", "Oregon", "Pennsylvania", "Rhode Island", "South Carolina", "South Dakota", "Tennessee", "Texas", "Utah", "Vermont", "Virginia", "Washington", "West Virginia", "Wisconsin", "Wyoming"];
  var GAS_BASE = { regular: 3.15, premium: 4.0, diesel: 3.75 }; // rough US averages, $/gal
  var GAS_STATE = { California: 1.5, Hawaii: 1.4, Washington: 1.1, Oregon: 0.8, Nevada: 0.75, Alaska: 0.65, Illinois: 0.4, Arizona: 0.3, Pennsylvania: 0.25, Idaho: 0.25, Utah: 0.2, "New York": 0.15, Michigan: 0.1, Colorado: 0.05, Texas: -0.4, Oklahoma: -0.45, Mississippi: -0.4, Louisiana: -0.35, Alabama: -0.35, Arkansas: -0.35, Tennessee: -0.3, "South Carolina": -0.3, Missouri: -0.3, Kansas: -0.25, Georgia: -0.25 };
  var COST_STATE = { Hawaii: 1.45, California: 1.25, "New York": 1.25, Massachusetts: 1.2, Alaska: 1.15, Washington: 1.1, "New Jersey": 1.1, Connecticut: 1.1, Oregon: 1.05, Colorado: 1.05, Maryland: 1.05, Illinois: 1.05, Texas: 0.95, Tennessee: 0.92, Ohio: 0.92, Indiana: 0.9, Missouri: 0.9, Iowa: 0.9, Nebraska: 0.9, Oklahoma: 0.88, Alabama: 0.88, Kentucky: 0.88, Kansas: 0.88, Mississippi: 0.85, Arkansas: 0.85, "West Virginia": 0.85 };
  var FUEL_NAME = { regular: "Regular", premium: "Premium", diesel: "Diesel" };
  var MEAL_AVG = { Breakfast: 12, Lunch: 18, Dinner: 30 }; // $ per person when no place is picked
  function startState() {
    var t = state.start ? (state.start.sub || "") + " " + (state.start.name || "") : "";
    var best = null;
    STATES.forEach(function (n) {
      if (t.indexOf(n) >= 0 && (!best || n.length > best.length)) best = n; // "West Virginia" over "Virginia"
    });
    return best;
  }
  function costLevel() {
    return COST_STATE[startState()] || 1;
  }
  function fuelPrice() {
    var f = logi().car.fuel || "regular";
    return (GAS_BASE[f] || GAS_BASE.regular) + (GAS_STATE[startState()] || 0);
  }
  function stayRate(it) {
    var base = { hotel: 165, motel: 105, guest_house: 150, chalet: 185, apartment: 170, hostel: 45, camp_site: 35, caravan_site: 50 }[it.value] || 140;
    var n = it.name || "";
    if (/motel 6|super 8|days inn|red roof|econo ?lodge|travelodge|rodeway|knights inn|americas best/i.test(n)) base = 85;
    else if (/holiday inn|hampton|la quinta|best western|comfort (inn|suites)|quality inn|fairfield|sleep inn|microtel|baymont|wingate|candlewood|country inn/i.test(n)) base = 135;
    else if (/marriott|hilton|hyatt|westin|sheraton|courtyard|embassy suites|doubletree|renaissance|kimpton|residence inn|homewood/i.test(n)) base = 210;
    else if (/four seasons|ritz|st\.? regis|waldorf|fairmont|\bspa\b|resort/i.test(n)) base = 320;
    return Math.round((base * costLevel()) / 5) * 5;
  }
  function mealCost(it, meal) {
    var base = { fast_food: 13, cafe: 12, bakery: 10, food_court: 14, restaurant: 24, deli: 13, ice_cream: 7, supermarket: 10, convenience: 8, marketplace: 12, butcher: 12, greengrocer: 10 }[it.value] || 18;
    var n = it.name || "";
    if (it.value === "restaurant") {
      if (/steak|chophouse|bistro|oyster|sushi|seafood|prime|trattoria|brasserie|fine dining|lodge/i.test(n)) base = 38;
      else if (/pizza|taco|burger|deli|drive-?in|diner|noodle|pho|teriyaki|bbq|sandwich|kebab|shawarma|falafel|halal|caf[eé]/i.test(n)) base = 17;
      if (meal === "Dinner") base *= 1.15;
    }
    if (meal === "Breakfast") base *= 0.8;
    return Math.round(base * costLevel());
  }

  function money(n) {
    return "$" + Math.round(n).toLocaleString();
  }
  function numOr(v, d) {
    var n = parseFloat(v);
    return isFinite(n) ? n : d;
  }
  function mapsLink(name, where) {
    return "https://www.google.com/maps/search/?api=1&query=" + encodeURIComponent(name + (where ? ", " + where : ""));
  }
  function isHomeSpot(pt) {
    return !!state.start && haversineKm(pt, state.start) < 1.5;
  }

  // Driving days and free days in calendar order.
  function calendar(data) {
    var p = data.plan;
    var free = data.free || [];
    var start = parseISO(state.startDate);
    var out = [];
    var fi = 0;
    function addFree() {
      var pos = free[fi];
      var num = pos + fi;
      out.push({ type: "free", pos: pos, num: num, date: TripCore.addDays(start, num) });
      fi++;
    }
    p.days.forEach(function (d) {
      while (fi < free.length && free[fi] <= d.index) addFree();
      out.push({ type: "drive", d: d, num: d.dayNum, date: d.date });
    });
    while (fi < free.length) addFree();
    return out;
  }
  function nightPlace(data, night) {
    if (!night) return null;
    if (night.leg != null) {
      var pt = pointAlong((data.geoms || data.legGeoms || [])[night.leg], night.frac);
      if (!pt) return null;
      return { name: night.name, label: "on the way to " + night.name, lat: pt.lat, lon: pt.lon };
    }
    return { name: night.name, label: night.name, lat: night.lat, lon: night.lon };
  }

  // Nights away from home, grouped into stays at one place.
  function staysOf(data) {
    var used = data.plan.daysUsed;
    var nights = [];
    var last = null;
    calendar(data).forEach(function (c) {
      var place = null;
      if (c.type === "drive") place = c.d.overnight ? nightPlace(data, c.d.night) : null;
      else if (c.pos > 0 && c.pos < used) place = last; // a free day mid-trip: same bed again
      if (place && isHomeSpot(place)) place = null;
      if (place) nights.push({ date: c.date, num: c.num, place: place });
      last = place;
    });
    var stays = [];
    nights.forEach(function (n) {
      var prev = stays[stays.length - 1];
      var lastNight = prev && prev.nights[prev.nights.length - 1];
      if (prev && prev.place.name === n.place.name && haversineKm(prev.place, n.place) < 3 && n.num === lastNight.num + 1) prev.nights.push(n);
      else stays.push({ place: n.place, nights: [n], key: n.place.name + "|" + n.place.lat.toFixed(2) + "," + n.place.lon.toFixed(2) });
    });
    return stays;
  }

  // Where you'll be around lunchtime on a driving day.
  function lunchSpot(d) {
    var pts = routePoints();
    for (var i = 0; i < d.items.length; i++) {
      var it = d.items[i];
      if (it.kind === "meal") return { place: { name: it.name, label: it.name, lat: it.lat, lon: it.lon }, at: it.at };
    }
    var noon = new Date(d.date.getFullYear(), d.date.getMonth(), d.date.getDate(), 12).getTime();
    for (var k = 0; k < d.items.length; k++) {
      var x = d.items[k];
      var start = x.at.getTime();
      if (x.kind === "visit" && start + x.dur >= noon && start <= noon + 90 * 60000) {
        var st = state.stops[x.stop];
        return { place: { name: st.name, label: st.name, lat: st.lat, lon: st.lon }, at: new Date(Math.max(start, noon)) };
      }
      if (x.kind === "drive" && !x.partial && start + x.dur >= noon - 30 * 60000 && start + x.dur <= noon + 150 * 60000) {
        var dest = pts[x.leg + 1];
        if (dest && !isHomeSpot(dest)) return { place: { name: dest.name, label: dest.name, lat: dest.lat, lon: dest.lon }, at: new Date(start + x.dur) };
      }
    }
    return null;
  }

  // Breakfast where you woke up, lunch where you'll be, dinner where you'll sleep. Not at home.
  function mealsOf(data) {
    var used = data.plan.daysUsed;
    var days = [];
    // Which stay each night belongs to, so breakfast and dinner know their hotel.
    var stayOfNight = {};
    staysOf(data).forEach(function (st) {
      st.nights.forEach(function (n) {
        stayOfNight[n.num] = st.key;
      });
    });
    var prev = null; // where last night was spent (null = home)
    calendar(data).forEach(function (c) {
      var slots = [];
      var label = "Day " + (c.num + 1) + " · " + fmtDate(c.date);
      if (c.type === "drive") {
        var d = c.d;
        if (prev) slots.push({ meal: "Breakfast", place: prev, at: d.start });
        var l = lunchSpot(d);
        if (l && !isHomeSpot(l.place)) slots.push({ meal: "Lunch", place: l.place, at: l.at });
        var night = d.overnight ? nightPlace(data, d.night) : null;
        if (night && isHomeSpot(night)) night = null;
        if (night) slots.push({ meal: "Dinner", place: night, at: null });
        prev = night;
      } else if (c.pos > 0 && c.pos < used && prev) {
        ["Breakfast", "Lunch", "Dinner"].forEach(function (m) {
          slots.push({ meal: m, place: prev, at: null });
        });
      }
      slots.forEach(function (sl) {
        sl.key = c.num + "-" + sl.meal.toLowerCase();
        // Breakfast: last night's bed. Dinner (and a free day's lunch): tonight's. A driving day's lunch: none.
        var night = sl.meal === "Breakfast" ? c.num - 1 : sl.meal === "Dinner" || c.type === "free" ? c.num : null;
        sl.stayKey = night != null ? stayOfNight[night] || null : null;
      });
      if (slots.length) days.push({ label: label, slots: slots });
    });
    return days;
  }

  /* Photon lookups shared by stays and food. */
  function photonGet(url) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () {
      ctrl.abort();
    }, 12000);
    return fetch(url, { signal: ctrl.signal }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    }).then(function (d) {
      return d.features || [];
    });
  }
  function photonAround(pt, km, tags) {
    return photonGet(
      PHOTON + "/reverse?limit=50&radius=" + km + "&lat=" + pt.lat.toFixed(5) + "&lon=" + pt.lon.toFixed(5) +
        tags.map(function (t) {
          return "&osm_tag=" + encodeURIComponent(t);
        }).join("")
    );
  }
  // Name search limited to a box around the spot (Photon's location hint alone isn't strict).
  function photonNamed(q, pt, deg) {
    var box = [pt.lon - deg, pt.lat - deg, pt.lon + deg, pt.lat + deg].map(function (v) {
      return v.toFixed(4);
    });
    return photonGet(PHOTON + "/api/?limit=15&q=" + encodeURIComponent(q) + "&bbox=" + box.join(",") + "&osm_tag=amenity&osm_tag=shop");
  }
  function placeItem(f, origin, labels) {
    var p = f.properties || {};
    var c = f.geometry && f.geometry.coordinates;
    if (!c || !p.name) return null;
    var pt = { lat: c[1], lon: c[0] };
    var street = [p.housenumber, p.street].filter(Boolean).join(" ");
    return {
      name: p.name,
      kind: labels[p.osm_value] || cap(String(p.osm_value || "place").replace(/_/g, " ")),
      value: p.osm_value,
      address: [street, p.city || p.town || p.village].filter(Boolean).join(", "),
      city: p.city || p.town || p.village || p.county || "",
      lat: pt.lat,
      lon: pt.lon,
      km: haversineKm(origin, pt),
      osm: p.osm_type && p.osm_id ? p.osm_type + p.osm_id : null,
    };
  }
  function uniqByName(items) {
    var seen = {};
    return items.filter(function (it) {
      var k = it.name.toLowerCase();
      if (seen[k]) return false;
      seen[k] = true;
      return true;
    });
  }
  function byKm(a, b) {
    return a.km - b.km;
  }

  function findStays(place) {
    var types = logi().stay.types;
    var tags = [];
    STAY_TYPES.forEach(function (t) {
      if (types[t[0]]) tags = tags.concat(t[2]);
    });
    if (!tags.length) return Promise.resolve({ items: [] });
    return photonAround(place, 15, tags).then(function (fs) {
      var items = fs
        .map(function (f) {
          return placeItem(f, place, STAY_LABEL);
        })
        .filter(Boolean)
        .sort(byKm);
      return { items: uniqByName(items).slice(0, 15) };
    });
  }

  function findFood(place, meal, groceries) {
    var diet = logi().food.diet;
    var dry = !!diet.noalcohol;
    var tags = groceries
      ? ["shop:supermarket", "shop:convenience", "shop:deli", "amenity:marketplace"]
      : ["amenity:restaurant", "amenity:cafe", "amenity:fast_food", "amenity:food_court"].concat(meal === "Breakfast" ? ["shop:bakery"] : []);
    var near = photonAround(place, 8, tags).then(function (fs) {
      return fs.length < 6 ? photonAround(place, 25, tags) : fs;
    });
    var wants = groceries
      ? []
      : Object.keys(DIET_QUERY).filter(function (k) {
          return diet[k];
        });
    var named = Promise.all(
      wants.map(function (k) {
        return photonNamed(DIET_QUERY[k], place, 0.3)
          .then(function (fs) {
            return fs.map(function (f) {
              var it = placeItem(f, place, FOOD_LABEL);
              if (it) it.diet = k;
              return it;
            });
          })
          .catch(function () {
            return [];
          });
      })
    );
    return Promise.all([near, named]).then(function (r) {
      function ok(it) {
        return it && FOOD_OK.test(it.value || "") && !(dry && BOOZE.test(it.name));
      }
      var matches = [].concat.apply([], r[1]).filter(function (it) {
        return ok(it) && it.km <= 35;
      });
      matches = uniqByName(matches.sort(byKm)).slice(0, 6);
      var taken = {};
      matches.forEach(function (m) {
        taken[m.name.toLowerCase()] = true;
      });
      var items = r[0]
        .map(function (f) {
          return placeItem(f, place, FOOD_LABEL);
        })
        .filter(function (it) {
          return ok(it) && !taken[it.name.toLowerCase()];
        })
        .sort(byKm);
      return { matches: matches, items: uniqByName(items).slice(0, 10), wants: wants };
    });
  }

  /* Rendering */
  function chipToggle(label, on, onClick) {
    var b = el("button", { type: "button", class: "chip" + (on ? " is-on" : ""), "aria-pressed": on ? "true" : "false", text: label });
    b.addEventListener("click", onClick);
    return b;
  }

  function syncLogiControls() {
    var l = logi();
    function setVal(id, v) {
      var inp = $(id);
      if (document.activeElement !== inp) inp.value = v == null ? "" : v;
    }
    setVal("logi-travelers", l.travelers);
    setVal("logi-budget", l.budget);
    setVal("car-mpg", l.car.mpg);
    $("car-fuel").value = l.car.fuel || "regular";
    setVal("car-rate", l.car.rate);
    setVal("stay-cap", l.stay.cap);
    setVal("food-per-day", l.food.perDay);
    $("lunch").value = String(l.food.lunch || 0);
    document.querySelectorAll("[data-car]").forEach(function (b) {
      var on = b.dataset.car === l.car.mode;
      b.classList.toggle("is-on", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
    $("car-rate-field").hidden = l.car.mode !== "rental";
    var types = $("stay-types");
    types.innerHTML = "";
    STAY_TYPES.forEach(function (t) {
      types.appendChild(
        chipToggle(t[1], !!l.stay.types[t[0]], function () {
          l.stay.types[t[0]] = !l.stay.types[t[0]];
          save();
          renderLogistics();
        })
      );
    });
    var diet = $("diet");
    diet.innerHTML = "";
    DIETS.forEach(function (d) {
      diet.appendChild(
        chipToggle(d[1], !!l.food.diet[d[0]], function () {
          l.food.diet[d[0]] = !l.food.diet[d[0]];
          save();
          renderLogistics();
        })
      );
    });
  }

  // Miles you drive on the route itself (walking, transit and flights don't burn your fuel).
  function routeMiles(data) {
    return (
      (data.modeLegs || data.legs).reduce(function (a, l) {
        return a + (l.car === false ? 0 : l.dist);
      }, 0) / 1609.344
    );
  }
  function tripDayCount(data) {
    return data.plan.daysUsed + (data.free || []).length;
  }

  // Road distance between two spots, from OSRM once fetched; until then straight line x 1.3.
  var roadCache = {};
  function roadMeters(a, b) {
    var key = coordStr([a, b]);
    var c = roadCache[key];
    if (c && c.m != null) return c.m;
    if (!c) {
      roadCache[key] = { pending: true };
      osrm("/route/v1/driving/" + key + "?overview=false")
        .then(function (d) {
          roadCache[key] = { m: d.routes[0].distance };
        })
        .catch(function () {
          roadCache[key] = { failed: true };
        })
        .then(function () {
          renderLogistics();
        });
    }
    return haversineKm(a, b) * 1000 * 1.3;
  }
  // Driving off the route: to the hotel and back out each stay, and to each meal and back
  // (from the hotel when breakfast or dinner is near one).
  function sideTrips(data) {
    var l = logi();
    var m = 0;
    var hotels = 0;
    var meals = 0;
    staysOf(data).forEach(function (st) {
      var pk = l.stay.picks[st.key];
      if (!pk) return;
      m += 2 * roadMeters(st.place, pk);
      hotels++;
    });
    mealsOf(data).forEach(function (dd) {
      dd.slots.forEach(function (sl) {
        var pk = l.food.picks[sl.key];
        if (!pk || haversineKm(pk, sl.place) > 30) return;
        var from = (sl.stayKey && l.stay.picks[sl.stayKey]) || sl.place;
        m += 2 * roadMeters(from, pk);
        meals++;
      });
    });
    return { miles: m / 1609.344, hotels: hotels, meals: meals };
  }
  function carCosts(data) {
    var c = logi().car;
    var route = routeMiles(data);
    var side = sideTrips(data);
    var miles = route + side.miles;
    var gal = miles / (c.mpg || 30);
    var days = tripDayCount(data);
    var price = fuelPrice();
    return { miles: miles, route: route, side: side, gal: gal, price: price, fuel: gal * price, days: days, rental: c.mode === "rental" ? (c.rate || 0) * days : 0 };
  }
  // Tickets and rides on legs that aren't driving, grouped by mode.
  function fareCosts(data) {
    var total = 0;
    var by = {};
    (data.modeLegs || []).forEach(function (l) {
      if (!l.fare) return;
      total += l.fare;
      by[l.mode] = (by[l.mode] || 0) + 1;
    });
    var note = MODES.filter(function (m) {
      return by[m[0]];
    })
      .map(function (m) {
        return by[m[0]] + " × " + m[1].toLowerCase();
      })
      .join(" · ");
    return { total: total, note: note };
  }

  function renderCar(data) {
    var c = logi().car;
    var cost = carCosts(data);
    var out = $("car-out");
    out.innerHTML = "";
    out.appendChild(el("span", null, [el("b", { text: Math.round(cost.miles) + " mi" }), " · about " + cost.gal.toFixed(1) + " gal · ", el("b", { text: money(cost.fuel) }), " in fuel"]));
    var sideBits = [];
    if (cost.side.hotels) sideBits.push(plural(cost.side.hotels, "hotel"));
    if (cost.side.meals) sideBits.push(plural(cost.side.meals, "meal"));
    out.appendChild(
      el("span", {
        class: "muted",
        text:
          Math.round(cost.route) + " mi on the route" +
          (sideBits.length ? " + " + Math.round(cost.side.miles) + " mi to and from your " + sideBits.join(" and ") + " (there and back)" : ". Choosing hotels and food adds the drive to them") +
          ".",
      })
    );
    var st = startState();
    out.appendChild(el("span", { class: "muted", text: FUEL_NAME[c.fuel || "regular"] + " runs about $" + cost.price.toFixed(2) + "/gal" + (st ? " in " + st : " (US average)") + ". An estimate; prices change." }));
    if (c.mode === "rental") {
      var start = parseISO(state.startDate);
      out.appendChild(
        el("span", null, [
          "Rental: " + plural(cost.days, "day") + " × " + money(c.rate || 0) + " = ",
          el("b", { text: money(cost.rental) }),
          ". Pick up near " + state.start.name + " " + fmtDate(start) + ", return " + fmtDate(TripCore.addDays(start, cost.days - 1)) + ".",
        ])
      );
    }
    var pts = routePoints();
    var longest = 0;
    var li = -1;
    (data.modeLegs || data.legs).forEach(function (l, i) {
      if (l.car === false) return;
      if (l.dist > longest) {
        li = i;
        longest = l.dist;
      }
    });
    if (li < 0) return;
    out.appendChild(
      el("span", { class: "muted" }, [
        "Longest drive: " + fmtMi(longest) + " (" + pts[li].name + " → " + pts[li + 1].name + ")." +
          (longest / 1609.344 > 200 ? " Fill up before you leave " + pts[li].name + "." : ""),
      ])
    );
  }

  function openToggle(kind, key) {
    var same = logiUI.open && logiUI.open.kind === kind && logiUI.open.key === key;
    logiUI.open = same ? null : { kind: kind, key: key };
    renderLogistics();
  }
  function isOpen(kind, key) {
    return !!logiUI.open && logiUI.open.kind === kind && logiUI.open.key === key;
  }

  // A lookup's result list, cached per spot and filters, loaded on first open.
  function lookupPanel(cacheKey, loadingText, load, fill) {
    var box = el("div", { class: "ideas" });
    logiUI.open.cacheKey = cacheKey;
    var entry = logiUI.cache[cacheKey];
    if (!entry) {
      entry = logiUI.cache[cacheKey] = { status: "loading" };
      load()
        .then(function (r) {
          entry.status = "done";
          entry.data = r;
        })
        .catch(function () {
          entry.status = "error";
        })
        .then(function () {
          if (logiUI.open && logiUI.open.cacheKey === cacheKey) {
            renderLogistics();
            fitResults();
          }
        });
    }
    if (entry.status === "loading") {
      box.appendChild(el("p", { class: "ideas__msg" }, [el("span", { class: "spinner", "aria-hidden": "true" }), loadingText]));
    } else if (entry.status === "error") {
      var retry = el("button", { type: "button", class: "link-btn", text: "Try again" });
      retry.addEventListener("click", function () {
        delete logiUI.cache[cacheKey];
        renderLogistics();
      });
      box.appendChild(el("p", { class: "ideas__msg" }, ["Couldn't load places right now. ", retry]));
    } else fill(box, entry.data);
    return box;
  }
  // o: {sub, price, badge, label, onChoose}
  function resultRow(it, o) {
    var idx = logiUI.results.length;
    logiUI.results.push({ it: it, o: o });
    var btn = el("button", { type: "button", class: "add-btn", text: o.label });
    btn.addEventListener("click", o.onChoose);
    var name = el("div", { class: "ideas__name" }, [
      el("a", { href: mapsLink(it.name, it.address || it.city), target: "_blank", rel: "noopener", text: it.name }),
      o.price ? el("span", { class: "price", title: "Typical price for this kind of place. Check real rates.", text: o.price }) : null,
    ]);
    var li = el("li", { class: "ideas__item" }, [
      el("div", { class: "ideas__text" }, [name, el("span", { text: o.sub }), o.badge ? el("em", { class: "badge", text: o.badge }) : null]),
      btn,
    ]);
    li.addEventListener("mouseenter", function () {
      var dot = logiUI.dots[idx];
      if (dot) dot.setStyle({ fillColor: accentColor(), radius: 9 }).bringToFront();
    });
    li.addEventListener("mouseleave", function () {
      var dot = logiUI.dots[idx];
      if (dot) dot.setStyle({ fillColor: "#16181d", radius: 6 });
    });
    return li;
  }
  function pickFrom(it) {
    return { name: it.name, kind: it.kind, value: it.value, address: it.address, city: it.city, lat: it.lat, lon: it.lon, osm: it.osm };
  }
  // Sort toggle above a result list. options: [[id, label]]; one option just says how it's sorted.
  function sortMode(kind, options) {
    var cur = logiUI.sort[kind];
    return options.some(function (o) {
      return o[0] === cur;
    })
      ? cur
      : options[0][0];
  }
  function sortBar(kind, n, options) {
    var cur = sortMode(kind, options);
    if (options.length === 1) return el("div", { class: "sortbar" }, [el("span", { text: n + " found · " + options[0][1].toLowerCase() + " first" })]);
    var bar = el("div", { class: "sortbar" }, [el("span", { text: n + " found · sort by" })]);
    options.forEach(function (o) {
      var on = cur === o[0];
      var b = el("button", { type: "button", class: on ? "is-on" : "", "aria-pressed": on ? "true" : "false", text: o[1] });
      b.addEventListener("click", function () {
        logiUI.sort[kind] = o[0];
        renderLogistics();
      });
      bar.appendChild(b);
    });
    return bar;
  }
  function sorted(items, mode, cost) {
    var out = items.slice();
    if (mode === "cheap")
      out.sort(function (a, b) {
        return cost(a) - cost(b) || a.km - b.km;
      });
    else out.sort(byKm);
    return out;
  }
  var STAY_SORTS = [["cheap", "Cheapest"]];
  function scrollList(rows) {
    var ul = el("ul", { class: "ideas__list ideas__list--scroll" });
    rows.forEach(function (r) {
      ul.appendChild(r);
    });
    return ul;
  }

  function renderStays(data, stays) {
    var l = logi();
    var ol = $("stays");
    ol.innerHTML = "";
    if (!stays.length) {
      ol.appendChild(el("li", { class: "plan-empty", text: "No nights away from home on this plan." }));
      return;
    }
    stays.forEach(function (st) {
      var n = st.nights.length;
      var first = st.nights[0];
      var when = fmtDate(first.date) + (n > 1 ? " · " + n + " nights" : " · 1 night");
      var pick = l.stay.picks[st.key];
      var head = el("div", { class: "plan-item__head" }, [
        el("span", { class: "pin pin--sm pin--stay", "aria-hidden": "true" }),
        el("b", { text: cap(st.place.label) }),
        el("span", { text: when }),
      ]);
      head.firstChild.innerHTML = ICON_BED;
      var kids = [head];
      if (pick) {
        if (pick.est == null) pick.est = stayRate(pick);
        var price = el("input", { type: "number", min: "0", step: "5", class: "input input--sm", placeholder: "~" + pick.est, "aria-label": "Nightly rate at " + pick.name });
        if (pick.price != null) price.value = pick.price;
        price.addEventListener("change", function () {
          pick.price = price.value === "" ? null : Math.max(0, numOr(price.value, 0));
          save();
          renderLogistics();
        });
        var change = el("button", { type: "button", class: "link-btn", text: isOpen("stay", st.key) ? "Close" : "Change" });
        change.addEventListener("click", function () {
          openToggle("stay", st.key);
        });
        var remove = el("button", { type: "button", class: "link-btn link-btn--muted", text: "Remove" });
        remove.addEventListener("click", function () {
          delete l.stay.picks[st.key];
          save();
          renderLogistics();
        });
        kids.push(
          el("div", { class: "pick" }, [
            el("div", { class: "pick__text" }, [
              el("a", { href: mapsLink(pick.name, pick.address || pick.city), target: "_blank", rel: "noopener", text: pick.name }),
              el("span", { text: [pick.kind, pick.address].filter(Boolean).join(" · ") }),
            ]),
            el("label", { class: "pick__price" }, ["$", price, el("span", { text: "/night" })]),
          ])
        );
        var actions = el("div", { class: "pick__actions" }, [
          el("a", { class: "link-btn", href: mapsLink(pick.name, pick.address || pick.city), target: "_blank", rel: "noopener", text: "Check rates ↗" }),
          change,
          remove,
        ]);
        kids.push(actions);
        if (pick.price != null && l.stay.cap && pick.price > l.stay.cap) kids.push(el("p", { class: "day__warn", text: "Over your " + money(l.stay.cap) + " cap by " + money(pick.price - l.stay.cap) + " a night." }));
      } else {
        var find = el("button", { type: "button", class: "link-btn plan-it", text: isOpen("stay", st.key) ? "Hide places" : "Find places to stay" });
        find.addEventListener("click", function () {
          openToggle("stay", st.key);
        });
        kids.push(el("div", { class: "pick__actions" }, [find]));
      }
      if (isOpen("stay", st.key)) {
        var typesKey = STAY_TYPES.filter(function (t) {
          return l.stay.types[t[0]];
        })
          .map(function (t) {
            return t[0];
          })
          .join(",");
        kids.push(
          lookupPanel(
            "stay|" + st.place.lat.toFixed(3) + "," + st.place.lon.toFixed(3) + "|" + typesKey,
            "Finding places to stay near " + st.place.name + "…",
            function () {
              return findStays(st.place);
            },
            function (box, res) {
              if (!typesKey) {
                box.appendChild(el("p", { class: "ideas__msg", text: "Pick at least one kind of place above." }));
                return;
              }
              if (!res.items.length) {
                box.appendChild(el("p", { class: "ideas__msg", text: "Nothing listed within 15 km. Try more kinds of places above." }));
                return;
              }
              box.appendChild(sortBar("stay", res.items.length, STAY_SORTS));
              var rows = sorted(res.items, sortMode("stay", STAY_SORTS), stayRate).map(function (it) {
                var chosen = pick && pick.name === it.name;
                var rate = stayRate(it);
                return resultRow(it, {
                  sub: [it.kind, it.address].filter(Boolean).join(" · "),
                  price: "~" + money(rate) + "/night",
                  badge: l.stay.cap && rate > l.stay.cap ? "Usually over your " + money(l.stay.cap) + " cap" : null,
                  label: chosen ? "Chosen" : "Choose",
                  onChoose: function () {
                    var keep = pick && pick.name === it.name ? pick.price : null;
                    l.stay.picks[st.key] = pickFrom(it);
                    l.stay.picks[st.key].price = keep;
                    l.stay.picks[st.key].est = rate;
                    logiUI.open = null;
                    save();
                    renderLogistics();
                    toast("Staying at " + it.name + ". Check rates, then enter yours.");
                  },
                });
              });
              box.appendChild(scrollList(rows));
              box.appendChild(el("p", { class: "ideas__note", text: "Places from OpenStreetMap; click a dot on the map to choose one too. Prices are typical estimates for the kind of place, not live rates: use Check rates, then enter what you'd pay." }));
            }
          )
        );
      }
      ol.appendChild(el("li", { class: "plan-item" + (isOpen("stay", st.key) ? " is-open" : "") }, kids));
    });
  }

  function renderMeals(data, days) {
    var l = logi();
    var ol = $("meals");
    ol.innerHTML = "";
    if (!days.length) {
      ol.appendChild(el("li", { class: "plan-empty", text: "Every meal on this plan is at home." }));
      return;
    }
    days.forEach(function (day) {
      var rows = el("ol", { class: "meal-rows" });
      day.slots.forEach(function (sl) {
        var pick = l.food.picks[sl.key];
        var stale = pick && haversineKm(pick, sl.place) > 30;
        var where = (sl.at ? "~" + fmtTime(sl.at) + " · " : "") + (sl.meal === "Dinner" || sl.meal === "Breakfast" ? "in " : "near ") + sl.place.label;
        var head = el("div", { class: "meal__head" }, [el("span", { class: "pin pin--sm pin--meal", "aria-hidden": "true" }), el("b", { text: sl.meal }), el("span", { text: where })]);
        head.firstChild.innerHTML = ICON_FORK;
        var kids = [head];
        var open = isOpen("meal", sl.key) || isOpen("grocery", sl.key);
        var hotel = sl.stayKey ? l.stay.picks[sl.stayKey] : null;
        if (hotel) kids.push(el("p", { class: "meal__hotel", text: "Your hotel: " + hotel.name }));
        if (pick && !stale) {
          var change = el("button", { type: "button", class: "link-btn", text: open ? "Close" : "Change" });
          change.addEventListener("click", function () {
            openToggle("meal", sl.key);
          });
          var remove = el("button", { type: "button", class: "link-btn link-btn--muted", text: "Remove" });
          remove.addEventListener("click", function () {
            delete l.food.picks[sl.key];
            save();
            renderLogistics();
          });
          kids.push(
            el("div", { class: "pick" }, [
              el("div", { class: "pick__text" }, [
                el("a", { href: mapsLink(pick.name, pick.address || pick.city), target: "_blank", rel: "noopener", text: pick.name }),
                el("span", { text: [pick.kind, pick.cost ? "~" + money(pick.cost) + "/person" : null, hotel ? fmtDist(haversineKm(hotel, pick)) + " from " + hotel.name : null, pick.address].filter(Boolean).join(" · ") }),
              ]),
              el("span", { class: "pick__actions" }, [change, remove]),
            ])
          );
        } else {
          if (stale) kids.push(el("p", { class: "ideas__msg", text: pick.name + " was picked for an earlier plan." }));
          var find = el("button", { type: "button", class: "link-btn plan-it", text: isOpen("meal", sl.key) ? "Hide" : "Find food" });
          find.addEventListener("click", function () {
            openToggle("meal", sl.key);
          });
          var groc = el("button", { type: "button", class: "link-btn link-btn--muted", text: isOpen("grocery", sl.key) ? "Hide" : "Groceries instead" });
          groc.addEventListener("click", function () {
            openToggle("grocery", sl.key);
          });
          kids.push(el("div", { class: "pick__actions" }, [find, groc]));
        }
        if (open) {
          var groceries = isOpen("grocery", sl.key);
          var dietKey = DIETS.filter(function (d) {
            return l.food.diet[d[0]];
          })
            .map(function (d) {
              return d[0];
            })
            .join(",");
          // With a hotel chosen, look around the hotel and measure from it.
          var center = hotel ? { name: hotel.name, lat: hotel.lat, lon: hotel.lon } : sl.place;
          var foodSorts = hotel ? [["near", "Closest to hotel"], ["cheap", "Cheapest"]] : [["cheap", "Cheapest"]];
          kids.push(
            lookupPanel(
              (groceries ? "grocery|" : "food|" + sl.meal + "|") + center.lat.toFixed(4) + "," + center.lon.toFixed(4) + "|" + dietKey,
              (groceries ? "Finding groceries near " : "Finding food near ") + center.name + "…",
              function () {
                return findFood(center, sl.meal, groceries);
              },
              function (box, res) {
                var slotName = day.label.split(" · ")[0] + " " + sl.meal.toLowerCase();
                function choose(it) {
                  return function () {
                    var pk = pickFrom(it);
                    pk.cost = mealCost(it, sl.meal);
                    pk.slot = slotName;
                    l.food.picks[sl.key] = pk;
                    logiUI.open = null;
                    save();
                    renderLogistics();
                    toast(sl.meal + ": " + it.name);
                  };
                }
                // "Already chosen for Day 1 dinner" when this spot is picked for another meal.
                function elsewhere(it) {
                  var hit = null;
                  Object.keys(l.food.picks).forEach(function (k) {
                    var pk = l.food.picks[k];
                    if (!hit && k !== sl.key && pk.name === it.name && haversineKm(pk, it) < 0.3) hit = pk.slot || "another meal";
                  });
                  return hit ? "Already chosen for " + hit : null;
                }
                function row(it) {
                  return resultRow(it, {
                    sub: [it.kind, hotel ? fmtDist(it.km) + " from hotel" : null, it.address].filter(Boolean).join(" · "),
                    price: "~" + money(mealCost(it, sl.meal)) + "/person",
                    badge: elsewhere(it),
                    label: "Choose",
                    onChoose: choose(it),
                  });
                }
                function costOf(it) {
                  return mealCost(it, sl.meal);
                }
                var dietNames = (res.wants || []).map(function (k) {
                  return k === "gluten" ? "gluten-free" : k;
                });
                var mode = sortMode("food", foodSorts);
                box.appendChild(sortBar("food", res.items.length + (res.matches ? res.matches.length : 0), foodSorts));
                if (res.matches && res.matches.length) {
                  box.appendChild(el("p", { class: "ideas__label", text: "Says " + dietNames.join(" or ") + " in the name" }));
                  box.appendChild(scrollList(sorted(res.matches, mode, costOf).map(row)));
                } else if (dietNames.length) {
                  box.appendChild(el("p", { class: "ideas__msg", text: "Nothing nearby says " + dietNames.join(" or ") + " in its name. Check menus below before you go." }));
                }
                if (res.items.length) {
                  if (res.matches && res.matches.length) box.appendChild(el("p", { class: "ideas__label", text: "Also nearby" }));
                  box.appendChild(scrollList(sorted(res.items, mode, costOf).map(row)));
                } else if (!res.matches || !res.matches.length) {
                  box.appendChild(el("p", { class: "ideas__msg", text: groceries ? "No grocery stores listed nearby." : "No places to eat listed nearby. Pack something." }));
                }
                box.appendChild(
                  el("p", {
                    class: "ideas__note",
                    text: "From OpenStreetMap; click a dot on the map to choose one too. Prices are typical estimates per person, not menus. Listings rarely say what a place serves" + (l.food.diet.noalcohol ? "; bars, pubs and breweries are left out" : "") + ". Check hours and menus before you go." + (hotel ? "" : sl.stayKey ? " Choose where you'll stay to see what's closest to it." : ""),
                  })
                );
              }
            )
          );
        }
        rows.appendChild(el("li", { class: "meal" + (open ? " is-open" : "") }, kids));
      });
      ol.appendChild(el("li", { class: "plan-item plan-item--day" }, [el("div", { class: "plan-item__day", text: day.label }), rows]));
    });
  }

  function renderExtras() {
    var l = logi();
    var ol = $("extras");
    var sig = l.extras
      .map(function (x) {
        return x.id;
      })
      .join(",");
    if (ol.dataset.sig === sig) return; // keep focus while typing
    ol.dataset.sig = sig;
    ol.innerHTML = "";
    l.extras.forEach(function (x) {
      var name = el("input", { type: "text", class: "input input--sm extras__name", placeholder: "What (e.g. park pass, parking)", "aria-label": "Cost name", maxlength: "60" });
      name.value = x.label || "";
      var amt = el("input", { type: "number", min: "0", step: "1", class: "input input--sm", placeholder: "$", "aria-label": "Amount", inputmode: "decimal" });
      if (x.amount != null) amt.value = x.amount;
      name.addEventListener("change", function () {
        x.label = name.value.trim();
        save();
        renderBudget(check.result, staysOf(check.result), mealsOf(check.result));
      });
      amt.addEventListener("change", function () {
        x.amount = amt.value === "" ? null : Math.max(0, numOr(amt.value, 0));
        save();
        renderBudget(check.result, staysOf(check.result), mealsOf(check.result));
      });
      var del = el("button", { type: "button", class: "icon-btn", "aria-label": "Remove this cost", title: "Remove" });
      del.innerHTML = ICON_X;
      del.addEventListener("click", function () {
        l.extras = l.extras.filter(function (y) {
          return y !== x;
        });
        save();
        renderLogistics();
      });
      ol.appendChild(el("li", { "data-id": x.id }, [name, el("span", { class: "extras__amt" }, ["$", amt]), del]));
    });
  }

  function renderBudget(data, stays, mealDays) {
    var l = logi();
    var car = carCosts(data);
    var days = car.days;
    var nights = 0;
    var estimated = 0;
    var lodging = 0;
    stays.forEach(function (st) {
      var pick = l.stay.picks[st.key];
      var n = st.nights.length;
      nights += n;
      var rate = pick && pick.price != null ? pick.price : pick && pick.est ? pick.est : l.stay.cap || Math.round(140 * costLevel());
      if (!(pick && pick.price != null)) estimated += n;
      lodging += rate * n;
    });
    // Food: a set daily amount if given; otherwise each meal out at its picked place's typical
    // price, or an average for that meal. Meals at home cost nothing here.
    var food = 0;
    var foodNote;
    var people = l.travelers || 1;
    if (l.food.perDay) {
      food = people * days * l.food.perDay;
      foodNote = people + " × " + plural(days, "day") + " × " + money(l.food.perDay);
    } else {
      var meals = 0;
      var picked = 0;
      mealDays.forEach(function (dd) {
        dd.slots.forEach(function (sl) {
          var pk = l.food.picks[sl.key];
          var ok = pk && haversineKm(pk, sl.place) <= 30;
          meals++;
          if (ok) picked++;
          food += people * (ok && pk.cost ? pk.cost : Math.round(MEAL_AVG[sl.meal] * costLevel()));
        });
      });
      foodNote = plural(meals, "meal") + " out for " + people + (picked ? " · " + picked + " chosen" : "") + (picked < meals ? " · " + (picked ? "the rest" : "all") + " at typical prices" : "");
    }
    var fares = fareCosts(data);
    // [label, note, amount, chart category]
    var rows = [];
    if (l.car.mode === "rental") rows.push(["Rental car", plural(days, "day") + " × " + money(l.car.rate || 0), car.rental, "rental"]);
    rows.push(["Fuel", Math.round(car.miles) + " mi · " + (l.car.mpg || 30) + " mpg · " + FUEL_NAME[l.car.fuel || "regular"].toLowerCase() + " ~$" + car.price.toFixed(2), car.fuel, "fuel"]);
    if (fares.total) rows.push(["Fares", fares.note + " · estimated", fares.total, "fares"]);
    rows.push(["Lodging", plural(nights, "night") + (estimated ? " · " + estimated + " estimated" : ""), lodging, "lodging"]);
    rows.push(["Food", foodNote, food, "food"]);
    l.extras.forEach(function (x) {
      if (x.amount) rows.push([x.label || "Other", "", x.amount, "other"]);
    });
    var total = rows.reduce(function (a, r) {
      return a + r[2];
    }, 0);

    var box = $("budget");
    box.innerHTML = "";
    var table = el("dl", { class: "budget__rows" });
    rows.forEach(function (r) {
      table.appendChild(el("div", null, [el("dt", null, [r[0], r[1] ? el("span", { text: r[1] }) : null]), el("dd", { text: money(r[2]) })]));
    });
    table.appendChild(
      el("div", { class: "budget__total" }, [
        el("dt", null, ["Total", l.travelers > 1 ? el("span", { text: money(total / l.travelers) + " per person" }) : null]),
        el("dd", { text: money(total) }),
      ])
    );
    box.appendChild(table);

    if (l.budget) {
      var diff = l.budget - total;
      box.appendChild(
        el("p", { class: "budget__verdict budget__verdict--" + (diff >= 0 ? "good" : "bad"), text: diff >= 0 ? money(diff) + " under your " + money(l.budget) + " budget" : money(-diff) + " over your " + money(l.budget) + " budget" })
      );
    }
    var chart = budgetChart(rows, total);
    if (chart) box.appendChild(chart);
    if (estimated)
      box.appendChild(
        el("p", {
          class: "ideas__note",
          text: "Nights without a rate you entered use the place's typical price" + (l.stay.cap ? ", or your " + money(l.stay.cap) + " cap if nothing's chosen." : ", or a typical rate for the area if nothing's chosen."),
        })
      );
  }

  /* Where the money goes: a donut with a legend of names, amounts and shares.
     Colors follow the category, never its size: same slot every time it appears. */
  var BUDGET_CATS = [
    ["lodging", "Lodging", 1],
    ["food", "Food", 2],
    ["fuel", "Fuel", 3],
    ["fares", "Fares", 4],
    ["rental", "Rental car", 5],
    ["other", "Other costs", 6],
  ];
  var SVGNS = "http://www.w3.org/2000/svg";
  function svg(tag, attrs) {
    var n = document.createElementNS(SVGNS, tag);
    Object.keys(attrs || {}).forEach(function (k) {
      n.setAttribute(k, attrs[k]);
    });
    return n;
  }
  function budgetChart(rows, total) {
    if (!(total > 0)) return null;
    var sums = {};
    rows.forEach(function (r) {
      sums[r[3]] = (sums[r[3]] || 0) + r[2];
    });
    var parts = BUDGET_CATS.filter(function (c) {
      return sums[c[0]] > 0.5;
    }).map(function (c) {
      return { id: c[0], label: c[1], slot: c[2], amount: sums[c[0]], share: sums[c[0]] / total };
    });
    if (!parts.length) return null;

    var R = 56; // outer radius
    var r = 36; // inner radius
    var C = 64; // center
    var root = svg("svg", { viewBox: "0 0 128 128", class: "pie__svg", role: "img", "aria-label": "Where the money goes: " + parts.map(function (p) {
      return p.label + " " + money(p.amount) + " (" + Math.round(p.share * 100) + "%)";
    }).join(", ") });
    function pt(rad, a) {
      return [C + rad * Math.sin(a), C - rad * Math.cos(a)];
    }
    var tip = el("div", { class: "pie__tip", hidden: "" });
    var legend = el("ul", { class: "pie__legend" });
    var marks = [];
    var a0 = 0;
    parts.forEach(function (p, i) {
      var a1 = a0 + p.share * Math.PI * 2;
      var s0 = a0;
      var s1 = a1;
      var mark;
      if (parts.length === 1) {
        mark = svg("circle", { cx: C, cy: C, r: (R + r) / 2, fill: "none", "stroke-width": R - r, class: "pie__ring pie--" + p.slot });
      } else {
        var big = a1 - a0 > Math.PI ? 1 : 0;
        var o0 = pt(R, a0), o1 = pt(R, a1), i1 = pt(r, a1), i0 = pt(r, a0);
        var d = "M" + o0.join(" ") + "A" + R + " " + R + " 0 " + big + " 1 " + o1.join(" ") + "L" + i1.join(" ") + "A" + r + " " + r + " 0 " + big + " 0 " + i0.join(" ") + "Z";
        mark = svg("path", { d: d, class: "pie__slice pie--" + p.slot });
      }
      root.appendChild(mark);
      marks.push(mark);
      var pct = p.share < 0.01 ? "<1%" : Math.round(p.share * 100) + "%";
      var item = el("li", { "data-i": String(i) }, [
        el("i", { class: "pie__swatch pie--" + p.slot, "aria-hidden": "true" }),
        el("span", { class: "pie__name", text: p.label }),
        el("span", { class: "pie__amt", text: money(p.amount) }),
        el("span", { class: "pie__pct", text: pct }),
      ]);
      legend.appendChild(item);
      function on(e) {
        marks.forEach(function (m, k) {
          m.classList.toggle("is-dim", k !== i);
        });
        legend.querySelectorAll("li").forEach(function (li, k) {
          li.classList.toggle("is-on", k === i);
        });
        tip.textContent = "";
        tip.appendChild(el("b", { text: p.label }));
        tip.appendChild(el("span", { text: money(p.amount) + " · " + pct + " of " + money(total) }));
        tip.hidden = false;
        var mid = (s0 + s1) / 2;
        var at = pt(R + 6, (marks.length > 1 ? mid : 0));
        tip.style.left = (at[0] / 128) * 100 + "%";
        tip.style.top = (at[1] / 128) * 100 + "%";
      }
      function off() {
        marks.forEach(function (m) {
          m.classList.remove("is-dim");
        });
        legend.querySelectorAll("li").forEach(function (li) {
          li.classList.remove("is-on");
        });
        tip.hidden = true;
      }
      mark.addEventListener("mouseenter", on);
      mark.addEventListener("mouseleave", off);
      item.addEventListener("mouseenter", on);
      item.addEventListener("mouseleave", off);
      a0 = a1;
    });
    var center = el("div", { class: "pie__center", "aria-hidden": "true" }, [el("b", { text: money(total) }), el("span", { text: "total" })]);
    var figure = el("div", { class: "pie__fig" }, [root, center, tip]);
    return el("figure", { class: "pie" }, [el("figcaption", { class: "ideas__label", text: "Where the money goes" }), el("div", { class: "pie__body" }, [figure, legend])]);
  }

  var logiLayer = L.layerGroup().addTo(map);
  function drawLogiPins() {
    logiLayer.clearLayers();
    logiUI.dots = [];
    if (state.view !== "logistics" || !check.result || !check.result.plan) return;
    var l = logi();
    Object.keys(l.stay.picks).forEach(function (k) {
      var pk = l.stay.picks[k];
      L.marker([pk.lat, pk.lon], { icon: pinIcon(ICON_BED, false, "pin--stay"), keyboard: false }).bindTooltip("Stay: " + pk.name).addTo(logiLayer);
    });
    Object.keys(l.food.picks).forEach(function (k) {
      var pk = l.food.picks[k];
      L.marker([pk.lat, pk.lon], { icon: pinIcon(ICON_FORK, false, "pin--meal pin--sm"), keyboard: false }).bindTooltip(pk.name).addTo(logiLayer);
    });
    logiUI.results.forEach(function (r, i) {
      var it = r.it;
      var btn = el("button", { type: "button", class: "add-btn add-btn--solid", text: r.o.label });
      btn.addEventListener("click", function () {
        map.closePopup();
        r.o.onChoose();
      });
      var pop = el("div", { class: "dot-pop" }, [
        el("b", { text: it.name }),
        el("span", { text: [r.o.price, r.o.sub].filter(Boolean).join(" · ") }),
        r.o.badge ? el("em", { text: r.o.badge }) : null,
        btn,
      ]);
      logiUI.dots[i] = L.circleMarker([it.lat, it.lon], { radius: 6, color: "#fff", weight: 1.5, fillColor: "#16181d", fillOpacity: 0.9, bubblingMouseEvents: false })
        .bindTooltip(it.name)
        .bindPopup(pop, { minWidth: 200, maxWidth: 260 })
        .addTo(logiLayer);
    });
  }
  function fitResults() {
    if (!logiUI.results.length) return;
    var b = L.latLngBounds(
      logiUI.results.map(function (r) {
        return [r.it.lat, r.it.lon];
      })
    );
    map.fitBounds(b, { padding: [60, 60], maxZoom: 14 });
  }

  function renderLogistics() {
    if (state.view !== "logistics") return;
    var status = $("logi-status");
    var body = $("logi-body");
    status.innerHTML = "";
    if (check.loading) {
      body.hidden = true;
      status.appendChild(el("div", { class: "loading" }, [el("span", { class: "spinner", "aria-hidden": "true" }), "Working out drive times…"]));
      return;
    }
    if (check.error) {
      body.hidden = true;
      var retry = el("button", { type: "button", class: "btn-secondary", text: "Try again" });
      retry.addEventListener("click", runCheck);
      status.appendChild(el("div", { class: "check-error" }, [el("p", { text: check.error }), retry]));
      return;
    }
    var data = check.result;
    if (!data || !data.plan || data.key !== tripKey()) {
      body.hidden = true;
      return;
    }
    body.hidden = false;
    logi();
    logiUI.results = [];
    syncLogiControls();
    var stays = staysOf(data);
    var mealDays = mealsOf(data);
    renderCar(data);
    renderStays(data, stays);
    renderMeals(data, mealDays);
    renderBudget(data, stays, mealDays);
    renderExtras();
    drawLogiPins();
  }

  // Inputs that are always on the page: bind once.
  (function () {
    var l = logi();
    function bind(id, set, replan) {
      $(id).addEventListener("change", function () {
        var v = $(id).value;
        set(v === "" ? null : numOr(v, null));
        save();
        if (replan && check.result) plan(check.result);
        else renderLogistics();
      });
    }
    bind("logi-travelers", function (v) {
      l.travelers = Math.max(1, Math.min(20, Math.round(v || 1)));
    });
    bind("logi-budget", function (v) {
      l.budget = v && v > 0 ? v : null;
    });
    bind("car-mpg", function (v) {
      l.car.mpg = v && v > 0 ? v : 30;
    });
    $("car-fuel").addEventListener("change", function () {
      l.car.fuel = $("car-fuel").value;
      save();
      renderLogistics();
    });
    bind("car-rate", function (v) {
      l.car.rate = v != null && v >= 0 ? v : 0;
    });
    bind("stay-cap", function (v) {
      l.stay.cap = v != null && v > 0 ? v : null;
    });
    bind("food-per-day", function (v) {
      l.food.perDay = v != null && v > 0 ? v : null;
    });
    $("add-extra").addEventListener("click", function () {
      var x = { id: uid(), label: "", amount: null };
      logi().extras.push(x);
      save();
      renderLogistics();
      var inp = document.querySelector('#extras [data-id="' + x.id + '"] input');
      if (inp) inp.focus();
    });
    var lunch = $("lunch");
    [[0, "None planned"], [30, "30 min"], [45, "45 min"], [60, "1 hr"]].forEach(function (o) {
      lunch.appendChild(el("option", { value: String(o[0]), text: o[1] }));
    });
    bind("lunch", function (v) {
      l.food.lunch = v || 0;
    }, true);
    document.querySelectorAll("[data-car]").forEach(function (b) {
      b.addEventListener("click", function () {
        l.car.mode = b.dataset.car;
        save();
        renderLogistics();
      });
    });
  })();

  // Day-window picker
  (function () {
    var sel = $("window-mode");
    Object.keys(TripCore.WINDOWS).forEach(function (k) {
      sel.appendChild(el("option", { value: k, text: TripCore.WINDOWS[k].label }));
    });
    sel.value = state.windowMode || "daylight";
    sel.addEventListener("change", function () {
      state.windowMode = sel.value;
      save();
      if (check.result) plan(check.result);
    });
    var md = $("max-drive");
    var mu = $("max-drive-unit");
    var cur = state.maxDrive || {};
    var msg = $("max-drive-msg");
    mu.value = cur.unit === "mi" ? "mi" : "hr";
    md.value = cur.value > 0 ? (mu.value === "hr" ? Math.min(24, cur.value) : cur.value) : "";
    function syncUnit() {
      md.step = mu.value === "mi" ? "25" : "0.5";
      md.min = "0";
      if (mu.value === "hr") md.max = "24";
      else md.removeAttribute("max");
    }
    syncUnit();
    function say(text) {
      msg.textContent = text;
      msg.hidden = !text;
      md.classList.toggle("is-invalid", !!text && /more than/.test(text));
    }
    // A limit has to be more than 0, and no more than the 24 hours in a day.
    function changed() {
      syncUnit();
      var raw = md.value.trim();
      var v = parseFloat(raw);
      say("");
      if (raw === "" && !md.validity.badInput) {
        state.maxDrive = { value: null, unit: mu.value };
      } else if (!(v > 0)) {
        say("Enter more than 0 " + (mu.value === "mi" ? "miles" : "hours") + ", or leave it empty for no limit.");
        return;
      } else {
        if (mu.value === "hr" && v > 24) {
          v = 24;
          md.value = "24";
          say("A day only has 24 hours, so the limit is 24.");
        }
        state.maxDrive = { value: v, unit: mu.value };
      }
      save();
      if (check.result) plan(check.result);
    }
    md.addEventListener("change", changed);
    mu.addEventListener("change", changed);
  })();

  /* ---------------------------------------------------------------- views */
  function setView(v) {
    if ((v === "check" || v === "logistics") && blocker()) v = "stops";
    if (v !== "check") editDay = null;
    state.view = v;
    save();
    map.closePopup();
    $("view-stops").hidden = v !== "stops";
    $("view-check").hidden = v !== "check";
    $("view-logistics").hidden = v !== "logistics";
    $("footer-stops").hidden = v !== "stops";
    $("footer-check").hidden = v !== "check";
    $("footer-logistics").hidden = v !== "logistics";
    renderSteps();
    $("panel-scroll").scrollTop = 0;
    drawIdeas();
    if (v === "check" || v === "logistics") runCheck();
    else {
      ideas.open = null;
      drawIdeas();
      drawMap();
      if (state.stops.length) fitAll();
    }
  }
  function renderSteps() {
    var v = state.view || "stops";
    var order = ["stops", "check", "logistics"];
    [["step-1", "stops"], ["step-2", "check"], ["step-3", "logistics"]].forEach(function (s) {
      var li = $(s[0]);
      var on = s[1] === v;
      li.classList.toggle("is-active", on);
      li.classList.toggle("is-done", order.indexOf(s[1]) < order.indexOf(v));
      var btn = li.querySelector("button");
      if (on) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });
    $("step-2").querySelector("button").disabled = !!blocker();
    $("step-3").querySelector("button").disabled = !!blocker();
  }
  document.querySelectorAll(".steps button[data-step]").forEach(function (b) {
    b.addEventListener("click", function () {
      setView(b.dataset.step);
    });
  });
  $("back-to-stops").addEventListener("click", function () {
    setView("stops");
  });
  $("to-logistics").addEventListener("click", function () {
    setView("logistics");
  });
  $("back-to-check").addEventListener("click", function () {
    setView("check");
  });

  $("clear-all").addEventListener("click", function () {
    var btn = $("clear-all");
    if (btn.dataset.confirm !== "1") {
      btn.dataset.confirm = "1";
      btn.textContent = "Click again to remove all " + state.stops.length + " stops";
      setTimeout(function () {
        btn.dataset.confirm = "";
        btn.textContent = "Clear all stops";
      }, 3000);
      return;
    }
    btn.dataset.confirm = "";
    btn.textContent = "Clear all stops";
    state.stops = [];
    commit();
  });

  /* ---------------------------------------------------------------- boot */
  function commit() {
    save();
    renderLength();
    renderStart();
    renderStops();
    renderSummary();
    renderSteps();
    drawMap();
  }

  Autocomplete($("stop-input"), $("stop-results"), function (p) {
    addStop(p);
  });
  Autocomplete($("start-input"), $("start-results"), function (p) {
    setStart(p);
  });

  commit();
  if (state.start || state.stops.length) fitAll();
  if (!state.start) locate(false);
  // Reopen where the person left off.
  setView((state.view === "check" || state.view === "logistics") && !blocker() ? state.view : "stops");
})();
