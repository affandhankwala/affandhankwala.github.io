/* Let's Go Somewhere (trip planner) — UI: trip dates, start, stops, route check.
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

  function pinIcon(label, isStart) {
    return L.divIcon({
      className: "map-pin",
      html: '<span class="pin' + (isStart ? " pin--start" : "") + '">' + label + "</span>",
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
    if (state.view === "check" && check.result && check.result.key === tripKey()) {
      drawRoute(check.result);
      return;
    }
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
  var highlightDay = null;
  function styleDayLines() {
    dayLines.forEach(function (line, i) {
      if (!line) return;
      var dim = highlightDay != null && i !== highlightDay;
      line.setStyle({ opacity: dim ? 0.25 : 0.95, weight: highlightDay === i ? 7 : 5 });
    });
    if (highlightDay != null && dayLines[highlightDay]) dayLines[highlightDay].bringToFront();
  }
  function drawRoute(res) {
    dayLines = [];
    var byDay = {};
    res.legGeoms.forEach(function (coords, k) {
      var d = res.plan.legDay[k];
      if (d == null) return;
      (byDay[d] = byDay[d] || []).push(
        coords.map(function (c) {
          return [c[1], c[0]];
        })
      );
    });
    Object.keys(byDay).forEach(function (d) {
      var segs = byDay[d];
      L.polyline(segs, { color: "#0b0d12", weight: 8, opacity: 0.35, interactive: false }).addTo(lineLayer);
      var line = L.polyline(segs, { color: dayColor(+d), weight: 5, opacity: 0.95 })
        .bindTooltip("Day " + (res.plan.days[+d].dayNum + 1))
        .addTo(lineLayer);
      dayLines[+d] = line;
    });
    if (highlightDay != null && !dayLines[highlightDay]) highlightDay = null;
    styleDayLines();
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
    var spotBtn = el("button", { type: "button", class: "add-btn add-btn--solid", text: "+ Add stop", disabled: "" });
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
      el("div", { class: "nh__eyebrow", text: "Near here" }),
      el("div", { class: "nh__spot" }, [el("div", null, [spotName, spotSub]), spotBtn]),
      el("div", { class: "nh__head" }, [el("span", { text: "Things to see nearby" }), radiusWrap]),
      list,
    ]);

    var spot = { name: "Dropped pin", sub: "", lat: latlng.lat, lon: latlng.lng, osm: null };
    spotBtn.addEventListener("click", function () {
      if (addStop(spot, { keepView: true })) {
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
            if (addStop({ name: it.name, sub: [it.kind, nearTown].filter(Boolean).join(" · "), lat: it.lat, lon: it.lon, osm: it.osm, type: it.type }, { keepView: true })) {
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
    if (state.view === "check") {
      toast("Go back to Edit stops to add places");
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
    var opts = {
      points: routePoints(),
      legs: data.legs,
      stops: state.stops,
      roundTrip: state.roundTrip,
      startDate: startDate,
      mode: state.windowMode || "daylight",
      leaveAt: leaveHours(),
      freeAt: state.freeAt || [],
    };
    data.plan = TripCore.schedule(opts);
    data.free = normFree(data.plan.daysUsed, state.freeAt);
    if (data.free.join() !== opts.freeAt.join()) {
      // Placement changed once the day count was known: reschedule so dates line up.
      opts.freeAt = data.free;
      data.plan = TripCore.schedule(opts);
      data.free = normFree(data.plan.daysUsed, data.free);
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
      });
      data.drops = TripCore.dropSavings(data.matrix, current, minutes, state.roundTrip);
    }
    renderCheck();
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
    data.legs.forEach(function (l) {
      driveMs += l.dur * 1000;
      dist += l.dist;
    });
    // Actual time at stops as scheduled, so an overnight stay counts the afternoon spent there.
    var visitMs = p.days.reduce(function (a, d) {
      return a + d.visitMs;
    }, 0);
    var t = $("totals");
    t.innerHTML = "";
    [["Driving", fmtDur(driveMs)], ["Distance", fmtMi(dist)], ["At stops", fmtDur(visitMs)]].forEach(function (x) {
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
        rows.appendChild(
          el("li", { class: "row row--drive" }, [el("span", { class: "t" }), el("span", { text: "Drive " + fmtDur(it.dur) + " · " + fmtMi(it.dist) + (it.partial ? " (part of the drive)" : "") })])
        );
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
      } else if (it.kind === "home") {
        rows.appendChild(el("li", { class: "row row--depart" }, [time, el("span", { text: "Back at " + it.name })]));
      }
    });

    var foot = d.overnight ? "Overnight " + d.overnight : d.finish === "home" ? "Home by " + fmtTime(d.finishAt) : d.finish === "end" ? "Trip ends at " + fmtTime(d.finishAt) : "";
    var kids = [head, bar, rows];
    if (d.over > 5 * 60000) kids.push(el("p", { class: "day__warn", text: "Runs " + fmtDur(d.over) + " past " + fmtTime(d.end) + "." }));
    if (beyond) kids.push(el("p", { class: "day__warn", text: "Past your return date." }));
    if (foot) kids.push(el("p", { class: "day__foot", text: foot }));

    var focused = highlightDay === d.index;
    var li = el(
      "li",
      { class: "day" + (beyond ? " day--beyond" : "") + (focused ? " is-focused" : ""), "data-day": String(d.index), tabindex: "0", title: "Show this day on the map", "aria-pressed": focused ? "true" : "false" },
      kids
    );
    function focusDay() {
      var line = dayLines[d.index];
      if (!line) return;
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
      if (on) map.fitBounds(line.getBounds(), { padding: [50, 50], maxZoom: 12 });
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
    var geoms = data.legGeoms || [];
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
      renderCheck();
    });
    var line = el("div", { class: "free__line" }, [
      el("span", { class: "free__where", text: cap(place.label) }),
      el("span", { class: "free__actions" }, [planBtn, earlier, later]),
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
      ideaDots[it.id] = L.circleMarker([it.lat, it.lon], { radius: 6, color: "#fff", weight: 1.5, fillColor: "#16181d", fillOpacity: 0.9 })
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
      box.appendChild(el("p", { class: "ideas__msg", text: "No well-known spots listed near " + place.near + "." }));
      return box;
    }
    var list = el("ul", { class: "ideas__list" });
    items.forEach(function (it) {
      var already = !!findDuplicate({ lat: it.lat, lon: it.lon });
      var add = el("button", { type: "button", class: "add-btn", text: already ? "Added" : "+ Add" });
      add.disabled = already;
      add.addEventListener("click", function () {
        // It takes this free day: its own day, rather than being squeezed into a neighbouring one.
        var stop = { name: it.title.replace(/\s\(.*\)$/, ""), sub: it.kind + " · near " + place.near, lat: it.lat, lon: it.lon, type: it.type, day: "free-" + uid() };
        // This free day gets used: drop it, and nudge later free days past the new driving day.
        var at = data.free.slice();
        var pos = at.splice(j, 1)[0];
        state.freeAt = at.map(function (n) {
          return n > pos ? n + 1 : n;
        });
        ideas.open = null;
        if (addStop(stop, { keepView: true, at: place.insert })) runCheck();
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
    box.appendChild(el("p", { class: "ideas__note", text: "Most-read Wikipedia articles nearby. Adding one makes it a stop and re-plans the trip." }));
    return box;
  }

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
  })();

  /* ---------------------------------------------------------------- views */
  function setView(v) {
    if (v === "check" && blocker()) v = "stops";
    state.view = v;
    save();
    map.closePopup();
    $("view-stops").hidden = v !== "stops";
    $("view-check").hidden = v !== "check";
    $("footer-stops").hidden = v !== "stops";
    $("footer-check").hidden = v !== "check";
    renderSteps();
    $("panel-scroll").scrollTop = 0;
    if (v === "check") runCheck();
    else {
      ideas.open = null;
      drawIdeas();
      drawMap();
      if (state.stops.length) fitAll();
    }
  }
  function renderSteps() {
    var v = state.view || "stops";
    [["step-1", "stops"], ["step-2", "check"]].forEach(function (s) {
      var li = $(s[0]);
      var on = s[1] === v;
      li.classList.toggle("is-active", on);
      li.classList.toggle("is-done", v === "check" && s[1] === "stops");
      var btn = li.querySelector("button");
      if (on) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });
    $("step-2").querySelector("button").disabled = !!blocker();
  }
  document.querySelectorAll(".steps button[data-step]").forEach(function (b) {
    b.addEventListener("click", function () {
      setView(b.dataset.step);
    });
  });
  $("back-to-stops").addEventListener("click", function () {
    setView("stops");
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
  setView(state.view === "check" && !blocker() ? "check" : "stops");
})();
