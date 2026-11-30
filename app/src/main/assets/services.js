"use strict";

const ParkingServices = (() => {
  const endpoints = {
    geocoding: "https://photon.komoot.io/api/",
    parking: [
      "https://overpass.private.coffee/api/interpreter",
      "https://overpass-api.de/api/interpreter",
    ],
    routing: "https://routing.openstreetmap.de/routed-car/route/v1/driving/",
  };

  const retryAfter = new Map();
  let lastRouteRequest = -Infinity;

  async function json(url, signal, timeout) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, timeout);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        if (response.status === 429 || response.status === 406) {
          retryAfter.set(new URL(url).origin, Date.now() + 30000);
        }
        throw new Error("HTTP " + response.status);
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  const valid = ([lat, lon]) => Number.isFinite(lat) && Math.abs(lat) <= 90
    && Number.isFinite(lon) && Math.abs(lon) <= 180;
  const radians = angle => angle * Math.PI / 180;

  function distance(a, b) {
    const lat = Math.sin(radians(b[0] - a[0]) / 2);
    const lon = Math.sin(radians(b[1] - a[1]) / 2);
    const h = lat * lat + Math.cos(radians(a[0])) * Math.cos(radians(b[0])) * lon * lon;
    return 12742000 * Math.asin(Math.sqrt(Math.min(1, Math.max(0, h))));
  }

  function formatDistance(meters) {
    return meters < 1000 ? Math.round(meters) + " m" : (meters / 1000).toFixed(1) + " km";
  }

  async function suggest(text, bias, signal) {
    const query = text.trim();
    const coordinates = query.match(/^([+-]?\d+(?:\.\d+)?)\s*,\s*([+-]?\d+(?:\.\d+)?)$/);
    if (coordinates) {
      const point = [Number(coordinates[1]), Number(coordinates[2])];
      return valid(point) ? [{ name: query, point }] : [];
    }
    const url = new URL(endpoints.geocoding);
    url.searchParams.set("q", query);
    url.searchParams.set("limit", "6");
    if (bias) {
      url.searchParams.set("lat", bias[0]);
      url.searchParams.set("lon", bias[1]);
      url.searchParams.set("zoom", "10");
    }
    const response = await json(url, signal, 9000);
    return response.features.flatMap(({ geometry, properties }) => {
      if (geometry?.type !== "Point") return [];
      const point = [geometry.coordinates[1], geometry.coordinates[0]];
      const street = [properties.street, properties.housenumber].filter(Boolean).join(" ");
      const name = [...new Set([properties.name, street, properties.city,
        properties.state, properties.country].filter(Boolean))].join(", ");
      return valid(point) && name ? [{ name, point }] : [];
    });
  }

  async function nearby(point, signal) {
    const [lat, lon] = point;
    const query = `[out:json][timeout:12];nwr(around:3000,${lat},${lon})[amenity=parking];out center;`;
    let error = new Error("Parking providers are busy");
    for (const endpoint of endpoints.parking) {
      if (retryAfter.get(new URL(endpoint).origin) > Date.now()) continue;
      try {
        const data = await json(endpoint + "?data=" + encodeURIComponent(query), signal, 14000);
        if (data.remark || !Array.isArray(data.elements)) throw new Error("Incomplete parking data");
        return data.elements.flatMap(item => {
          const position = item.center || item;
          const point = [position.lat, position.lon];
          const tags = item.tags || {};
          if (!valid(point) || ["no", "private", "permit"].includes(tags.access)
            || tags.motorcar === "no" || tags.parking === "private"
            || tags.parking === "garage_boxes") return [];
          return [{ id: item.type + "/" + item.id, point, tags,
            name: tags.name || tags.brand || "Parking area" }];
        }).map(spot => ({ ...spot, distance: distance(point, spot.point) }))
          .sort((a, b) => a.distance - b.distance).slice(0, 24);
      } catch (failure) {
        if (signal.aborted) throw failure;
        error = failure;
      }
    }
    throw error;
  }

  function instruction(step) {
    const { type, modifier, exit } = step.maneuver;
    const road = step.name ? " onto " + step.name : "";
    switch (type) {
      case "depart": return step.name ? "Head out on " + step.name : "Head towards the route";
      case "arrive": return "Arrive at the parking area";
      case "roundabout":
      case "rotary": return (exit ? "At the roundabout, take exit " + exit : "Enter the roundabout") + road;
      case "roundabout turn": return "At the roundabout, turn " + (modifier || "ahead") + road;
      case "exit roundabout":
      case "exit rotary": return "Exit the roundabout" + road;
      case "merge": return "Merge" + (modifier ? " " + modifier : "") + road;
      case "off ramp": return "Take the exit" + (modifier ? " " + modifier : "") + road;
      case "on ramp": return "Take the ramp" + road;
      case "fork": return "Keep " + (modifier || "straight") + road;
      case "end of road": return "At the end of the road, turn " + (modifier || "ahead") + road;
      default:
        if (modifier === "uturn") return "Make a U-turn" + road;
        if (!modifier || modifier === "straight") return "Continue straight" + road;
        return "Turn " + modifier + road;
    }
  }

  async function route(from, to, signal) {
    const delay = lastRouteRequest + 1000 - performance.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    lastRouteRequest = performance.now();
    const coordinates = [from, to].map(([lat, lon]) => lon + "," + lat).join(";");
    const url = endpoints.routing + coordinates + "?steps=true&overview=full&geometries=geojson";
    const data = await json(url, signal, 12000);
    const result = data.routes?.[0];
    if (data.code !== "Ok" || !result || !result.legs?.[0]?.steps?.length) throw new Error("No driving route");
    const points = result.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
    const segments = [0];
    for (let i = 1; i < points.length; i++) {
      segments.push(segments[i - 1] + distance(points[i - 1], points[i]));
    }
    let offset = 0;
    const steps = result.legs.flatMap(leg => leg.steps.map(step => {
      const entry = { at: offset, distance: step.distance, text: instruction(step) };
      offset += step.distance;
      return entry;
    }));
    return { points, segments, steps, distance: result.distance, duration: result.duration,
      arrival: points[points.length - 1] };
  }

  function locateOnRoute(point, route, progress) {
    let nearest = { distance: Infinity, progress };
    const ends = route.segments;
    const scale = Math.cos(radians(point[0]));
    for (let i = 1; i < route.points.length; i++) {
      if (ends[i] < progress - 45 || ends[i - 1] > progress + 500) continue;
      const a = route.points[i - 1];
      const b = route.points[i];
      const dx = (b[1] - a[1]) * scale;
      const dy = b[0] - a[0];
      const length = dx * dx + dy * dy;
      const dot = (point[1] - a[1]) * scale * dx + (point[0] - a[0]) * dy;
      const t = length ? Math.min(1, Math.max(0, dot / length)) : 0;
      const projected = [a[0] + t * dy, a[1] + t * (b[1] - a[1])];
      const gap = distance(point, projected);
      if (gap < nearest.distance) {
        nearest = { distance: gap, progress: ends[i - 1] + t * (ends[i] - ends[i - 1]) };
      }
    }
    return nearest;
  }

  return { suggest, nearby, route, locateOnRoute, distance, formatDistance };
})();
