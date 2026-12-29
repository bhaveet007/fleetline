try { var t = localStorage.getItem("fleetline.theme"); if (t === "day" || t === "night") document.documentElement.dataset.theme = t; } catch (e) {}
