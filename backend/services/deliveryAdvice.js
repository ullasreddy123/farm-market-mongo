// Turns the Open-Meteo forecast (free, no key) into plain delivery advice for a
// farmer. The good / caution / avoid rating is calculated here by fixed rules,
// so the advice is not made up by the AI; Gemini only explains it.

const GEO_URL = () => process.env.OPEN_METEO_GEO_URL || "https://geocoding-api.open-meteo.com/v1/search";
const FORECAST_URL = () => process.env.OPEN_METEO_FORECAST_URL || "https://api.open-meteo.com/v1/forecast";

async function getJson(url, params) {
  const u = new URL(url);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const res = await fetch(u, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Rating rules (thresholds are easy to tune):
//   avoid   : heavy rain (10 mm+), likely rain with 5 mm+, thunderstorm, or very strong wind
//   caution : some rain (2 mm+) or 40%+ chance, extreme heat (38 C+), or strong wind
//   good    : otherwise
function rateDay({ rainMm, rainChance, tempMax, windKmh, code }) {
  const avoid = [];
  const caution = [];
  if (rainMm >= 10) avoid.push(`heavy rain expected (${Math.round(rainMm)} mm)`);
  else if (rainChance >= 70 && rainMm >= 5) avoid.push(`rain very likely (${rainChance}% chance, ${Math.round(rainMm)} mm)`);
  if (code >= 95) avoid.push("thunderstorm possible");
  if (windKmh >= 50) avoid.push(`very strong wind (${Math.round(windKmh)} km/h)`);

  if (!avoid.length) {
    if (rainMm >= 2 || rainChance >= 40) caution.push(`some rain possible (${rainChance}% chance)`);
    if (tempMax >= 38) caution.push(`very hot (${Math.round(tempMax)} C)`);
    if (windKmh >= 35) caution.push(`strong wind (${Math.round(windKmh)} km/h)`);
  }
  if (avoid.length) return { rating: "avoid", reasons: avoid };
  if (caution.length) return { rating: "caution", reasons: caution };
  return { rating: "good", reasons: [] };
}

async function getDeliveryAdvice({ place, perishable = true }) {
  const query = String(place || "").trim().slice(0, 80);
  if (!query) return { available: false, message: "Which village or town will the delivery start from?" };

  try {
    const geo = await getJson(GEO_URL(), { name: query, count: 5 });
    const results = geo.results || [];
    const spot = results.find((r) => r.country_code === "IN") || results[0];
    if (!spot) return { available: false, message: `I couldn't find a place called "${query}". Try the nearest town or district.` };

    const fc = await getJson(FORECAST_URL(), {
      latitude: spot.latitude,
      longitude: spot.longitude,
      daily: "weathercode,precipitation_sum,precipitation_probability_max,temperature_2m_max,wind_speed_10m_max",
      timezone: "auto",
      forecast_days: 3,
    });
    const d = fc.daily;
    const days = d.time.map((date, i) => {
      const day = {
        date,
        rainMm: d.precipitation_sum[i] ?? 0,
        rainChance: d.precipitation_probability_max[i] ?? 0,
        tempMax: d.temperature_2m_max[i],
        windKmh: d.wind_speed_10m_max[i] ?? 0,
        code: d.weathercode[i] ?? 0,
      };
      return { ...day, ...rateDay(day) };
    });

    const score = { good: 0, caution: 1, avoid: 2 };
    const best = days.reduce((a, b) => (score[b.rating] < score[a.rating] ? b : a));

    const tips = [];
    if (days.some((x) => x.rating !== "good")) tips.push("Cover the load with a tarpaulin and use a covered vehicle if rain is possible.");
    if (perishable && days.some((x) => x.tempMax >= 33)) tips.push("For vegetables and fruits, load early in the morning (before 9 AM) and keep produce in shade, since afternoons are hot.");
    if (days.some((x) => x.rating === "avoid")) tips.push("On heavy-rain days roads can be slippery or flooded, so postpone if you can.");
    if (best.rating === "good") tips.push("Pick the best day below to deliver.");

    return {
      available: true,
      location: [spot.name, spot.admin1].filter(Boolean).join(", "),
      days: days.map(({ code, ...rest }) => rest),
      bestDay: { date: best.date, rating: best.rating },
      allDaysRisky: best.rating !== "good",
      tips,
      source: "Open-Meteo forecast",
    };
  } catch (err) {
    return { available: false, message: "I couldn't get the weather forecast right now. Please try again in a moment." };
  }
}

module.exports = { getDeliveryAdvice, rateDay };
