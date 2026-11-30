/* Let's Go Somewhere — planner core: pure functions, no DOM, no network.
   Daylight windows, drive-time buffers, day-by-day scheduling, stop ordering.
   Exposed as window.TripCore. */
(function (root) {
  "use strict";

  var HOUR = 3600000;
  var MIN = 60000;
  var SPLIT_VISIT = 240 * MIN; // visits this long (half day+) may span two days
  var MIN_PART = 90 * MIN; // ...but only start one with at least this much day left

  /* ---------------------------------------------------- suggested time */
  // Typical time at a place by its OpenStreetMap type. Rough and deliberately round.
  var SUGGESTED = {
    city: 240, town: 180, village: 90, hamlet: 45, suburb: 60, neighbourhood: 60, quarter: 60,
    locality: 45, island: 180, national_park: 240, protected_area: 180, nature_reserve: 120,
    park: 60, garden: 60, beach: 60, peak: 180, volcano: 240, waterfall: 90, viewpoint: 30,
    attraction: 60, museum: 90, zoo: 180, aquarium: 120, theme_park: 360, gallery: 60,
    cave_entrance: 90, hot_spring: 120, glacier: 120, arch: 45, lighthouse: 45, castle: 90,
    fort: 90, monument: 20, memorial: 20, ruins: 45, water: 45, lake: 45, bay: 45,
    trailhead: 120, camp_site: 60, picnic_site: 45, winery: 60, brewery: 60,
    restaurant: 60, cafe: 30, fuel: 15,
  };
  function suggestedMinutes(type) {
    return SUGGESTED[type] || 60;
  }

  /* ------------------------------------------------------------- dates */
  function addDays(d, n) {
    var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    x.setDate(x.getDate() + n);
    return x;
  }
  function atLocalHour(d, h) {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(h), Math.round((h % 1) * 60));
  }

  /* ---------------------------------------------------------- daylight */
  // Sunrise/sunset algorithm from the Almanac for Computers (USNO), accurate to ~1-2 min.
  // zenith 90.833 = sunrise/sunset, 96 = civil twilight.
  function mod(a, b) {
    return a - b * Math.floor(a / b);
  }
  function sunEvent(date, lat, lng, zenith, rising) {
    var rad = Math.PI / 180;
    var y = date.getFullYear();
    var start = Date.UTC(y, 0, 1);
    var dayUTC = Date.UTC(y, date.getMonth(), date.getDate());
    var N = Math.round((dayUTC - start) / 86400000) + 1;
    var lngHour = lng / 15;
    var t = N + ((rising ? 6 : 18) - lngHour) / 24;
    var M = 0.9856 * t - 3.289;
    var L = mod(M + 1.916 * Math.sin(M * rad) + 0.02 * Math.sin(2 * M * rad) + 282.634, 360);
    var RA = mod(Math.atan(0.91764 * Math.tan(L * rad)) / rad, 360);
    RA = (RA + Math.floor(L / 90) * 90 - Math.floor(RA / 90) * 90) / 15;
    var sinDec = 0.39782 * Math.sin(L * rad);
    var cosDec = Math.cos(Math.asin(sinDec));
    var cosH = (Math.cos(zenith * rad) - sinDec * Math.sin(lat * rad)) / (cosDec * Math.cos(lat * rad));
    if (cosH > 1 || cosH < -1) return null; // sun never rises / never sets that day
    var H = (rising ? 360 - Math.acos(cosH) / rad : Math.acos(cosH) / rad) / 15;
    var UT = mod(H + RA - 0.06571 * t - 6.622 - lngHour, 24);
    // UT is hours past midnight UTC, but on which UTC date? Pick the one nearest local solar noon.
    var res = dayUTC + UT * HOUR;
    var noon = dayUTC + (12 - lngHour) * HOUR;
    while (res - noon > 12 * HOUR) res -= 24 * HOUR;
    while (noon - res > 12 * HOUR) res += 24 * HOUR;
    return new Date(res);
  }
  function daylight(date, lat, lon) {
    var dawn = sunEvent(date, lat, lon, 96, true);
    var dusk = sunEvent(date, lat, lon, 96, false);
    var rise = sunEvent(date, lat, lon, 90.833, true);
    var set = sunEvent(date, lat, lon, 90.833, false);
    if (!dawn || !dusk || !rise || !set) return null;
    return { dawn: dawn, dusk: dusk, rise: rise, set: set };
  }

  var WINDOWS = {
    daylight: { label: "Daylight (dawn to dusk)" },
    "8-18": { label: "8 am – 6 pm", from: 8, to: 18 },
    "8-20": { label: "8 am – 8 pm", from: 8, to: 20 },
    "7-22": { label: "7 am – 10 pm", from: 7, to: 22 },
  };

  // The usable window for one day. Daylight = civil dawn to civil dusk at that spot.
  function dayWindow(mode, date, lat, lon) {
    var light = daylight(date, lat, lon);
    if (mode === "daylight") {
      if (light) return { start: light.dawn, end: light.dusk, light: light };
      // Polar day/night: fall back to a fixed window.
      return { start: atLocalHour(date, 8), end: atLocalHour(date, 20), light: null };
    }
    var w = WINDOWS[mode] || WINDOWS["8-20"];
    return { start: atLocalHour(date, w.from), end: atLocalHour(date, w.to), light: light };
  }

  /* ------------------------------------------------------ drive buffer */
  // Routing engines are optimistic on slow, winding roads (the WesternWA26 log found
  // SR-112-type legs 15-20% under). Pad by the leg's average speed.
  function roadFactor(distM, durS) {
    if (!durS) return 1;
    var kmh = distM / 1000 / (durS / 3600);
    if (kmh < 60) return 1.2;
    if (kmh < 85) return 1.1;
    return 1.03;
  }

  /* -------------------------------------------------------- scheduling */
  /* points: [{name, lat, lon}] - start, each stop, and (round trip) start again.
     legs:   [{dur (seconds, buffered), dist (meters), mode, car, noSplit}] - points.length - 1 of them.
             car = false: not you driving (walk, bus, flight...), so it doesn't count against the
             driving limit. noSplit: a bus, train or flight can't stop for the night part-way.
     stops:  [{name, minutes, nights, day}] in visiting order. nights > 0 = stay over, minutes ignored.
             day = a group id: stops sharing one get a day to themselves (e.g. planned on a free day).
     leaveAt: optional {dayIndex: hour of day} - start that driving day at this time instead.
     freeAt:  optional [n, ...] - a free day sits after n driving days, pushing later days back a date.
     lunchMs: optional - reserve this long for lunch once the day passes 11:30 (skipped after 3 pm).
     maxDriveMs / maxDriveM: optional - most driving allowed in one day, by time and/or distance.
     Returns { days: [...], legDay: [dayIndex per leg], daysUsed }. */
  function schedule(o) {
    var days = [];
    var legDay = [];
    var loc = o.points[0];
    var day = null;
    var guard = 0;

    var leaveAt = o.leaveAt || {};
    var freeAt = o.freeAt || [];
    function openDay(departName) {
      var i = days.length;
      // Calendar position: free days placed before this driving day push it later.
      var num = i;
      freeAt.forEach(function (n) {
        if (n <= i) num++;
      });
      var date = addDays(o.startDate, num);
      var w = dayWindow(o.mode, date, loc.lat, loc.lon);
      var start = w.start;
      if (leaveAt[i] != null) {
        start = atLocalHour(date, leaveAt[i]);
        // Keep at least an hour of day so a very late start can't make an empty day.
        if (start.getTime() > w.end.getTime() - HOUR) start = new Date(w.end.getTime() - HOUR);
      }
      day = {
        index: i,
        dayNum: num,
        date: date,
        start: start,
        end: w.end,
        dawn: w.start,
        custom: leaveAt[i] != null,
        light: w.light,
        cursor: start.getTime(),
        items: [{ kind: "depart", at: start, name: departName || loc.name, enRoute: !!departName }],
        driveMs: 0, // all travel time, whatever the mode
        distM: 0,
        carMs: 0, // just the driving, for the daily driving limit
        carM: 0,
        visitMs: 0,
        // Time that stretches to fill the day: an overnight stay, or the first part of a long visit.
        // It can give way, so it doesn't make a day "full".
        flexMs: 0,
        mealMs: 0,
        lunch: false,
        over: 0,
        overnight: null,
        night: null,
        finish: null,
      };
      days.push(day);
    }
    // where: {name, lat, lon} for a place, or {name, leg, frac} for a night part-way along a leg.
    function closeDay(label, departName, where) {
      day.overnight = label;
      day.night = where || null;
      openDay(departName);
    }
    function left() {
      return day.end.getTime() - day.cursor;
    }
    function busy() {
      return day.cursor > day.start.getTime();
    }
    function windowMs() {
      return day.end.getTime() - day.start.getTime();
    }
    var curLeg = 0;
    function addDrive(ms, distM, dest, partial) {
      var lg = o.legs[curLeg] || {};
      day.items.push({ kind: "drive", at: new Date(day.cursor), dur: ms, dist: distM, to: dest.name, leg: curLeg, partial: partial, mode: lg.mode || "drive" });
      day.cursor += ms;
      day.driveMs += ms;
      day.distM += distM || 0;
      if (lg.car !== false) {
        day.carMs += ms;
        day.carM += distM || 0;
      }
    }
    // How much of this leg today's driving limit still allows (ms). Infinity without a limit.
    var maxMs = o.maxDriveMs || 0;
    var maxM = o.maxDriveM || 0;
    function roomFor(leg, fresh) {
      var room = Infinity;
      if (leg.car === false) return room;
      var usedMs = fresh ? 0 : day.carMs;
      var usedM = fresh ? 0 : day.carM;
      if (maxMs) room = Math.min(room, maxMs - usedMs);
      if (maxM && leg.dist > 0) room = Math.min(room, ((maxM - usedM) / leg.dist) * leg.dur * 1000);
      return Math.max(0, room);
    }

    function addVisit(ms, dest, k, extra) {
      var it = { kind: "visit", at: new Date(day.cursor), dur: ms, name: dest.name, stop: k };
      for (var key in extra || {}) it[key] = extra[key];
      day.items.push(it);
      day.cursor += ms;
      day.visitMs += ms;
      if (it.stay || it.split === "start" || it.split === "middle") day.flexMs += ms;
      if (day.cursor > day.end.getTime()) day.over = Math.max(day.over, day.cursor - day.end.getTime());
    }

    // A lunch stop where you are, once you've arrived somewhere after 11:30.
    var lunchMs = o.lunchMs || 0;
    function maybeLunch() {
      if (!lunchMs || day.lunch) return;
      var t = new Date(day.cursor);
      var h = t.getHours() + t.getMinutes() / 60;
      if (h < 11.5 || h > 15) return;
      day.items.push({ kind: "meal", meal: "lunch", at: t, dur: lunchMs, name: loc.name, lat: loc.lat, lon: loc.lon });
      day.cursor += lunchMs;
      day.mealMs += lunchMs;
      day.lunch = true;
    }

    openDay();
    var lastLeg = o.legs.length - 1;
    for (var k = 0; k <= lastLeg; k++) {
      curLeg = k;
      var leg = o.legs[k];
      var dest = o.points[k + 1];
      var isHome = o.roundTrip && k === lastLeg;
      var stop = isHome ? null : o.stops[k];
      var nights = stop ? stop.nights || 0 : 0;
      var visitMs = stop && !nights ? stop.minutes * MIN : 0;
      var driveMs = leg.dur * 1000;
      // How much of the visit has to happen today for leaving now to be worth it.
      // Long visits can start this afternoon and carry on tomorrow; an overnight stay only needs the drive.
      var needToday = visitMs >= SPLIT_VISIT ? Math.min(visitMs, MIN_PART) : visitMs;

      // Entering or leaving an "own day" group starts a fresh day (the drive home can still follow).
      var group = stop ? stop.day || null : null;
      var prevGroup = k > 0 ? o.stops[k - 1].day || null : null;
      if (!isHome && busy() && group !== prevGroup) closeDay("near " + loc.name, null, loc);

      // Not enough day left for the drive plus that much visit, or today's driving limit is
      // nearly used up and a fresh day would cover more of it: sleep here, go in the morning.
      var fresh = roomFor(leg, true);
      var minPart = Math.min(45 * MIN, fresh / 2);
      var room = roomFor(leg);
      if (busy() && (driveMs + needToday > left() || (driveMs > room && (driveMs <= fresh || room < minPart)))) closeDay("near " + loc.name, null, loc);
      legDay[k] = day.index;

      // A drive longer than what's left of the day (or of the driving limit) gets split across days.
      var remaining = driveMs;
      function avail() {
        return Math.min(left(), roomFor(leg));
      }
      // A bus, train or flight goes in one piece, even if it runs late.
      while (!leg.noSplit && remaining > avail() && guard++ < 200) {
        var midDrive = remaining < driveMs;
        if (avail() < minPart) {
          if (midDrive) closeDay("en route to " + dest.name, "on to " + dest.name, { name: dest.name, leg: k, frac: 1 - remaining / driveMs });
          else closeDay(busy() ? "near " + loc.name : null, null, loc);
          continue;
        }
        var part = avail();
        addDrive(part, (leg.dist * part) / driveMs, dest, true);
        remaining -= part;
        closeDay("en route to " + dest.name, "on to " + dest.name, { name: dest.name, leg: k, frac: 1 - remaining / driveMs });
      }
      addDrive(remaining, (leg.dist * remaining) / driveMs, dest, remaining < driveMs);
      loc = dest;
      if (!isHome) maybeLunch();

      if (isHome) {
        day.items.push({ kind: "home", at: new Date(day.cursor), name: dest.name });
        day.finish = "home";
        break;
      }
      var lastStop = !o.roundTrip && k === lastLeg;

      // Planned stay: the rest of today here, sleep here, extra nights are full days here.
      if (nights) {
        addVisit(Math.max(0, left()), dest, k, { nights: nights, stay: "arrive" });
        if (lastStop) continue; // a one-way trip simply ends here
        for (var n = 1; n <= nights; n++) {
          closeDay("in " + dest.name, null, dest);
          if (n < nights) addVisit(windowMs(), dest, k, { stay: "full" });
        }
        continue;
      }

      if (visitMs > left()) {
        if (visitMs >= SPLIT_VISIT && left() >= MIN_PART) {
          // Long visit: use the rest of today, finish tomorrow morning.
          var rest = visitMs - left();
          addVisit(left(), dest, k, { split: "start" });
          closeDay("near " + dest.name, null, dest);
          while (rest > left() && guard++ < 200) {
            rest -= left();
            addVisit(left(), dest, k, { split: "middle" });
            closeDay("near " + dest.name, null, dest);
          }
          addVisit(rest, dest, k, { split: "end" });
          maybeLunch();
          continue;
        }
        // Arrived too late to do a short visit justice: stay nearby, visit first thing tomorrow.
        if (visitMs <= windowMs()) closeDay("near " + dest.name, null, dest);
      }
      addVisit(visitMs, dest, k);
      maybeLunch();
    }
    if (!o.roundTrip) day.finish = "end";

    days.forEach(function (d) {
      d.used = d.cursor - d.start.getTime();
      d.window = d.end.getTime() - d.start.getTime();
      d.busy = d.used - d.flexMs;
      d.util = d.window > 0 ? d.busy / d.window : 1;
      d.over = Math.max(d.over, d.cursor - d.end.getTime(), 0);
      d.finishAt = new Date(d.cursor);
    });
    return { days: days, legDay: legDay, daysUsed: days.length };
  }

  /* ---------------------------------------------------------- ordering */
  // matrix[i][j]: seconds from point i to j. Index 0 is the start, 1..n are stops.
  function orderCost(m, order, roundTrip) {
    if (!order.length) return 0;
    var c = m[0][order[0]];
    for (var i = 1; i < order.length; i++) c += m[order[i - 1]][order[i]];
    if (roundTrip) c += m[order[order.length - 1]][0];
    return c;
  }

  function permutations(arr, fn) {
    var a = arr.slice();
    var c = a.map(function () {
      return 0;
    });
    fn(a);
    var i = 0;
    while (i < a.length) {
      if (c[i] < i) {
        var j = i % 2 ? c[i] : 0;
        var t = a[j];
        a[j] = a[i];
        a[i] = t;
        fn(a);
        c[i]++;
        i = 0;
      } else {
        c[i] = 0;
        i++;
      }
    }
  }

  // Exact for up to 8 stops, nearest-neighbour + 2-opt beyond that.
  function bestOrder(m, n, roundTrip) {
    var ids = [];
    for (var i = 1; i <= n; i++) ids.push(i);
    if (n <= 1) return { order: ids, cost: orderCost(m, ids, roundTrip) };
    var best = null;
    var bestCost = Infinity;
    if (n <= 8) {
      permutations(ids, function (p) {
        var c = orderCost(m, p, roundTrip);
        if (c < bestCost) {
          bestCost = c;
          best = p.slice();
        }
      });
      return { order: best, cost: bestCost };
    }
    var left = ids.slice();
    var order = [];
    var cur = 0;
    while (left.length) {
      var bi = 0;
      for (var k = 1; k < left.length; k++) if (m[cur][left[k]] < m[cur][left[bi]]) bi = k;
      cur = left.splice(bi, 1)[0];
      order.push(cur);
    }
    bestCost = orderCost(m, order, roundTrip);
    var improved = true;
    var rounds = 0;
    while (improved && rounds++ < 50) {
      improved = false;
      for (var a = 0; a < n - 1; a++) {
        for (var b = a + 1; b < n; b++) {
          var cand = order.slice(0, a).concat(order.slice(a, b + 1).reverse(), order.slice(b + 1));
          var cc = orderCost(m, cand, roundTrip);
          if (cc < bestCost - 1) {
            order = cand;
            bestCost = cc;
            improved = true;
          }
        }
      }
    }
    return { order: order, cost: bestCost };
  }

  /* Find a visiting order worth suggesting. Ranks by days needed, then time past the
     day window, then driving: the shortest drive can still pack into more days.
     o: { matrix, distances, start, stops, roundTrip, startDate, mode }
     Returns { order (1-based stop indices), days, curDays, saved (s of driving) } or null. */
  function suggestOrder(o) {
    var n = o.stops.length;
    if (n < 2) return null;
    function evaluate(order) {
      var points = [o.start];
      var legs = [];
      var prev = 0;
      order.forEach(function (s) {
        points.push(o.stops[s - 1]);
        legs.push({ dur: o.matrix[prev][s], dist: o.distances ? o.distances[prev][s] : 0 });
        prev = s;
      });
      if (o.roundTrip) {
        points.push(o.start);
        legs.push({ dur: o.matrix[prev][0], dist: o.distances ? o.distances[prev][0] : 0 });
      }
      var plan = schedule({
        points: points,
        legs: legs,
        stops: order.map(function (s) {
          return o.stops[s - 1];
        }),
        roundTrip: o.roundTrip,
        startDate: o.startDate,
        mode: o.mode,
        leaveAt: o.leaveAt,
        lunchMs: o.lunchMs,
        maxDriveMs: o.maxDriveMs,
        maxDriveM: o.maxDriveM,
      });
      var over = plan.days.reduce(function (a, d) {
        return a + d.over;
      }, 0);
      return { order: order.slice(), days: plan.daysUsed, over: over, drive: orderCost(o.matrix, order, o.roundTrip) };
    }
    function better(a, b) {
      if (a.days !== b.days) return a.days < b.days;
      if (Math.abs(a.over - b.over) > 5 * MIN) return a.over < b.over;
      return a.drive < b.drive;
    }
    var ids = [];
    for (var i = 1; i <= n; i++) ids.push(i);
    var cur = evaluate(ids);
    var best = cur;
    if (n <= 6) {
      permutations(ids, function (p) {
        var c = evaluate(p);
        if (better(c, best)) best = c;
      });
    } else {
      var drive = bestOrder(o.matrix, n, o.roundTrip).order;
      [drive, drive.slice().reverse()].forEach(function (p) {
        var c = evaluate(p);
        if (better(c, best)) best = c;
      });
    }
    var saved = cur.drive - best.drive;
    var fewerDays = best.days < cur.days;
    if (!fewerDays && !(best.over < cur.over - 15 * MIN) && !(saved > 15 * 60 && saved > cur.drive * 0.05)) return null;
    return { order: best.order, days: best.days, curDays: cur.days, saved: saved };
  }

  // Time saved by skipping each stop: its visit plus the detour to reach it.
  function dropSavings(m, order, minutes, roundTrip) {
    var n = order.length;
    return order
      .map(function (s, p) {
        var prev = p === 0 ? 0 : order[p - 1];
        var next = p === n - 1 ? (roundTrip ? 0 : null) : order[p + 1];
        var detour = m[prev][s] + (next != null ? m[s][next] - m[prev][next] : 0);
        return { stop: s - 1, seconds: Math.max(0, detour) + minutes[s - 1] * 60 };
      })
      .sort(function (a, b) {
        return b.seconds - a.seconds;
      });
  }

  /* ---------------------------------------------------------- geometry */
  // Cut a route line into legs at each (snapped) waypoint, walking forward so
  // out-and-back routes that pass a point twice are cut at the right visit.
  function splitGeometry(coords, waypoints) {
    var legs = [];
    var from = 0;
    function d2(a, b) {
      var dx = (a[0] - b[0]) * Math.cos((a[1] * Math.PI) / 180);
      var dy = a[1] - b[1];
      return dx * dx + dy * dy;
    }
    var NEAR = Math.pow(0.0004, 2); // ~40 m
    for (var w = 1; w < waypoints.length; w++) {
      var target = waypoints[w];
      var hit = -1;
      var bestI = from;
      var bestD = Infinity;
      for (var i = from; i < coords.length; i++) {
        var dd = d2(coords[i], target);
        if (dd < bestD) {
          bestD = dd;
          bestI = i;
        }
        if (dd < NEAR && i > from) {
          hit = i;
          break;
        }
      }
      var cut = w === waypoints.length - 1 ? coords.length - 1 : hit >= 0 ? hit : bestI;
      legs.push(coords.slice(from, cut + 1));
      from = cut;
    }
    return legs;
  }

  root.TripCore = {
    addDays: addDays,
    daylight: daylight,
    dayWindow: dayWindow,
    WINDOWS: WINDOWS,
    roadFactor: roadFactor,
    schedule: schedule,
    orderCost: orderCost,
    bestOrder: bestOrder,
    suggestOrder: suggestOrder,
    suggestedMinutes: suggestedMinutes,
    dropSavings: dropSavings,
    splitGeometry: splitGeometry,
  };
})(window);
