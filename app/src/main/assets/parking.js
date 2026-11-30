"use strict";

const byId = id => document.getElementById(id);
const { suggest, nearby, route, locateOnRoute, distance, formatDistance } = ParkingServices;
const map = L.map("map", { maxBounds: [[-85, -360], [85, 360]] }).setView([20, 0], 2);
map.attributionControl.setPrefix(false);
const tiles = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
});
const parkingPins = L.layerGroup().addTo(map);
const destinationPins = L.layerGroup().addTo(map);
const routeLines = L.layerGroup().addTo(map);
const locationPins = L.layerGroup().addTo(map);

let mode = "home";
let latestFix;
let locationEnabled = true;
let waitingForFix = false;
let livePin;
let destination;
let selected;
let activeRoute;
let driving = false;
let progress = 0;
let offRoute = 0;
let lastRouteAttempt = 0;
let parkingRequest;
let routeRequest;
let searchRequest;
let searchTimer;
let locationTimer;

function status(text = "") {
  byId("status").textContent = text;
  byId("status").hidden = !text;
}

function freshLocation() {
  return locationEnabled && latestFix && Date.now() - latestFix.time < 25000 ? latestFix : null;
}

function cancelSearch() {
  clearTimeout(searchTimer);
  searchRequest?.abort();
  searchRequest = null;
  byId("suggestions").replaceChildren();
  byId("suggestions").hidden = true;
}

function updateDrivingState() {
  document.body.classList.toggle("driving", driving);
  window.ParkingScreen?.setDriving(driving);
  byId("drive").hidden = driving;
  byId("stop").hidden = !driving;
  byId("guidance").hidden = !driving;
  byId("search").hidden = mode !== "custom" || driving;
  byId("results").hidden = !parkingPins.getLayers().length || driving;
  if (mode !== "home") map.invalidateSize({ pan: false });
}

function clearRoute() {
  routeRequest?.abort();
  routeRequest = null;
  activeRoute = null;
  driving = false;
  progress = 0;
  offRoute = 0;
  lastRouteAttempt = 0;
  selected?.pin.setIcon(parkingIcon(false));
  selected = null;
  routeLines.clearLayers();
  byId("route").hidden = true;
  byId("directions").open = false;
  byId("steps").replaceChildren();
  updateDrivingState();
}

function clearParking() {
  parkingRequest?.abort();
  parkingRequest = null;
  parkingPins.clearLayers();
  byId("parking-list").replaceChildren();
  clearRoute();
}

function changeMode(next) {
  mode = next;
  waitingForFix = false;
  cancelSearch();
  clearParking();
  destinationPins.clearLayers();
  locationPins.clearLayers();
  livePin = null;
  destination = null;
  byId("chosen").hidden = true;
  byId("query").value = "";
  const home = next === "home";
  byId("home").hidden = !home;
  byId("back").hidden = home;
  byId("reset").hidden = home;
  byId("search").hidden = next !== "custom";
  byId("map").hidden = home;
  status();
  window.scrollTo(0, 0);
  if (home) {
    tiles.remove();
    return;
  }
  map.invalidateSize({ pan: false });
  const fix = freshLocation();
  map.setView(fix?.point || [20, 0], fix ? 15 : 2);
  tiles.addTo(map);
  if (fix) showLivePin(fix.point);
}

function parkingIcon(selected) {
  return L.divIcon({
    className: "parking-pin" + (selected ? " selected" : ""),
    html: "P",
    iconSize: [28, 28],
  });
}

function showLivePin(point) {
  if (livePin) {
    livePin.setLatLng(point);
    return;
  }
  livePin = L.circleMarker(point, { color: "#fff", weight: 2, fillColor: "#1264a3",
    fillOpacity: 1, radius: 7 }).addTo(locationPins);
}

function listButton(list, text, action) {
  const row = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  button.className = "secondary";
  button.textContent = text;
  button.addEventListener("click", action);
  row.append(button);
  list.append(row);
}

async function findParking(point) {
  clearParking();
  const request = new AbortController();
  parkingRequest = request;
  status("Finding parking within 3 km…");
  map.setView(point, 15);
  try {
    const spots = await nearby(point, request.signal);
    if (parkingRequest !== request) return;
    if (!spots.length) {
      status("No mapped parking found within 3 km. Try a different location.");
      return;
    }
    const list = byId("parking-list");
    spots.forEach(spot => {
      const fee = spot.tags.fee === "yes" ? " • paid" : spot.tags.fee === "no" ? " • free" : "";
      const label = spot.name + " · " + formatDistance(spot.distance) + " away" + fee;
      spot.pin = L.marker(spot.point, { icon: parkingIcon(false), title: label, alt: label })
        .addTo(parkingPins).on("click", () => chooseParking(spot));
      listButton(list, label, () => chooseParking(spot));
    });
    map.fitBounds(L.latLngBounds([point, ...spots.map(spot => spot.point)]),
      { padding: [24, 24], maxZoom: 16 });
    updateDrivingState();
    status("Select a parking area for directions. Availability is unknown.");
  } catch {
    if (parkingRequest === request) status("Parking search is unavailable. Tap Reset to try again.");
  } finally {
    if (parkingRequest === request) parkingRequest = null;
  }
}

function findNearMe() {
  const fix = freshLocation();
  if (fix) {
    findParking(fix.point);
    return;
  }
  waitingForFix = true;
  status(locationEnabled ? "Waiting for your location…" : "Turn on device location to find parking.");
}

function chooseDestination(place) {
  cancelSearch();
  byId("query").value = place.name;
  byId("query").blur();
  destination = place;
  byId("chosen").textContent = "Searching near " + place.name;
  byId("chosen").hidden = false;
  destinationPins.clearLayers();
  L.circleMarker(place.point, { color: "#fff", weight: 2, fillOpacity: 1,
    fillColor: "#723900", radius: 9 }).addTo(destinationPins);
  findParking(place.point);
}

async function searchPlaces() {
  cancelSearch();
  const query = byId("query").value.trim();
  if (query.length < 3) {
    status("Enter at least three characters to search.");
    return;
  }
  const request = new AbortController();
  searchRequest = request;
  status("Searching for places…");
  try {
    const matches = await suggest(query, freshLocation()?.point, request.signal);
    if (searchRequest !== request) return;
    const list = byId("suggestions");
    for (const place of matches) listButton(list, place.name, () => chooseDestination(place));
    list.hidden = !matches.length;
    status(matches.length ? "" : "No matching places. Try a different name or address.");
  } catch {
    if (searchRequest === request) status("Place search is unavailable. Try again.");
  } finally {
    if (searchRequest === request) searchRequest = null;
  }
}

function drawRoute(result, focus) {
  routeLines.clearLayers();
  L.polyline(result.points, { color: "#155fcc", weight: 6, opacity: .9 }).addTo(routeLines);
  if (focus) map.fitBounds(L.latLngBounds([...result.points, selected.point]),
    { padding: [22, 22], maxZoom: 17 });
  byId("route-summary").textContent = selected.name + " · " + formatDistance(result.distance)
    + " · " + Math.max(1, Math.round(result.duration / 60)) + " min";
  byId("steps").replaceChildren(...result.steps.map(step => {
    const row = document.createElement("li");
    row.textContent = step.text + (step.distance > 1 ? " · " + formatDistance(step.distance) : "");
    return row;
  }));
}

async function loadRoute(from, action) {
  routeRequest?.abort();
  const request = new AbortController();
  routeRequest = request;
  lastRouteAttempt = Date.now();
  byId("drive").disabled = true;
  status(action === "reroute" ? "Updating route…" : "Getting driving directions…");
  try {
    const result = await route(from, selected.point, request.signal);
    if (routeRequest !== request) return;
    activeRoute = result;
    progress = 0;
    offRoute = 0;
    driving = action !== "preview";
    drawRoute(result, !driving);
    byId("route").hidden = false;
    updateDrivingState();
    status();
    if (driving) {
      if (action === "start") window.scrollTo(0, 0);
      const fix = freshLocation();
      if (fix && fix.accuracy <= 100) guide(fix);
      else byId("guidance").textContent = "Waiting for an accurate location…";
    }
  } catch {
    if (routeRequest === request) {
      status("Driving route unavailable. " + (driving ? "Keep following the displayed route." : "Try again."));
      byId("route-summary").textContent = activeRoute ? byId("route-summary").textContent : selected.name;
    }
  } finally {
    if (routeRequest === request) {
      routeRequest = null;
      byId("drive").disabled = false;
    }
  }
}

function chooseParking(spot) {
  if (driving) return;
  clearRoute();
  selected = spot;
  selected.pin.setIcon(parkingIcon(true));
  byId("route-summary").textContent = spot.name;
  byId("route").hidden = false;
  byId("drive").disabled = false;
  byId("route").scrollIntoView({ block: "nearest" });
  const from = freshLocation()?.point;
  if (from) loadRoute(from, "preview");
  else status("Waiting for your location to show driving directions.");
}

function guide(fix) {
  if (!activeRoute || fix.accuracy > 100) {
    byId("guidance").textContent = "Waiting for an accurate location…";
    return;
  }
  map.setView(fix.point, Math.max(map.getZoom(), 17), { animate: false });
  const current = locateOnRoute(fix.point, activeRoute, progress);
  const nextProgress = Math.max(progress, current.progress);
  const remaining = activeRoute.segments[activeRoute.segments.length - 1] - nextProgress;
  if (fix.accuracy <= 35 && remaining <= 55 && distance(fix.point, activeRoute.arrival) <= 35) {
    const name = selected.name;
    changeMode("home");
    status("You’ve arrived at " + name + ".");
    return;
  }
  if (current.distance > Math.max(55, fix.accuracy * 1.5)) {
    offRoute++;
    if (offRoute >= 3 && !routeRequest && Date.now() - lastRouteAttempt > 20000) {
      loadRoute(fix.point, "reroute");
    }
    return;
  }
  offRoute = 0;
  progress = nextProgress;
  const step = activeRoute.steps.find(step => step.at > progress - 8 && step.at > 0);
  byId("guidance").textContent = step
    ? (step.at - progress > 15 ? "In " + formatDistance(step.at - progress) + " · " : "") + step.text
    : "Approaching the parking area";
}

window.parkingLocation = (lat, lon, accuracy, age) => {
  latestFix = { point: [lat, lon], accuracy, time: Date.now() - age };
  clearTimeout(locationTimer);
  locationTimer = setTimeout(() => {
    if (driving) byId("guidance").textContent = "Location signal lost. Follow the displayed route.";
  }, Math.max(0, 25000 - age));
  if (!freshLocation() || mode === "home") return;
  showLivePin(latestFix.point);
  if (waitingForFix) {
    waitingForFix = false;
    findParking(latestFix.point);
  } else if (driving) {
    guide(latestFix);
  } else if (selected && !activeRoute && !routeRequest && !lastRouteAttempt) {
    loadRoute(latestFix.point, "preview");
  }
};

window.parkingLocationEnabled = enabled => {
  locationEnabled = enabled;
  if (waitingForFix) findNearMe();
  if (!enabled) {
    locationPins.clearLayers();
    livePin = null;
    if (driving) byId("guidance").textContent = "Turn on device location to resume live guidance.";
  }
};

window.parkingLocationPaused = () => {
  latestFix = null;
  clearTimeout(locationTimer);
  locationPins.clearLayers();
  livePin = null;
};

window.parkingBack = () => {
  if (mode === "home") return false;
  changeMode("home");
  return true;
};

byId("back").onclick = window.parkingBack;
byId("nearby").onclick = () => { changeMode("nearby"); findNearMe(); };
byId("custom").onclick = () => { changeMode("custom"); byId("query").focus(); };
byId("reset").onclick = () => {
  changeMode(mode);
  if (mode === "nearby") findNearMe();
};
byId("query").addEventListener("input", () => {
  cancelSearch();
  if (destination) {
    destination = null;
    destinationPins.clearLayers();
    byId("chosen").hidden = true;
    clearParking();
  }
  status();
  if (byId("query").value.trim().length >= 3) searchTimer = setTimeout(searchPlaces, 500);
});
byId("search-form").addEventListener("submit", event => {
  event.preventDefault();
  searchPlaces();
});
byId("drive").onclick = () => {
  const fix = freshLocation();
  if (!fix) {
    status(locationEnabled ? "Wait for your location before starting." : "Turn on device location before starting.");
    return;
  }
  if (fix.accuracy > 100) {
    status("Wait for a more accurate location before starting.");
    return;
  }
  loadRoute(fix.point, "start");
};
byId("stop").onclick = () => {
  const spot = selected;
  driving = false;
  updateDrivingState();
  chooseParking(spot);
};
