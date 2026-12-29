"use strict";

const isMobileDevice = navigator.userAgentData?.mobile === true
  || /Android|iPhone|iPad|iPod|Windows Phone/i.test(navigator.userAgent)
  || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (isMobileDevice) {
  for (const link of document.querySelectorAll(".mall")) {
    link.href = "https://m.anranego.com/#/";
  }
}

const categories = ["电子科技", "安然健康家", "功能纺织", "保健食品", "健康食品", "养颜护肤", "家居生活"];
const source = window.PRICE_DATA;
const byId = (id) => document.getElementById(id);
const query = byId("query");
const filters = byId("filters");
const products = byId("products");
const formatter = new Intl.NumberFormat("zh-CN", {maximumFractionDigits:2,useGrouping:false});
const dateFormatter = new Intl.DateTimeFormat("zh-CN", {
  timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit",
  hour:"2-digit", minute:"2-digit", hourCycle:"h23"
});

function element(tag, text, className) {
  const result = document.createElement(tag);
  if (text !== undefined && text !== null) result.textContent = text;
  if (className) result.className = className;
  return result;
}

function normalized(text) {
  return (text ?? "").toString().normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function money(min, max = min, symbol = true) {
  if (min == null) return "待更新";
  const low = (symbol ? "¥" : "") + formatter.format(min);
  return max > min ? low + "–" + formatter.format(max) : low;
}

function rowFor(item) {
  const article = element("article", null, "item");
  const expandable = item.variants.length > 1 || Boolean(item.url);
  const content = expandable ? element("details") : article;
  if (expandable) article.append(content);
  const summary = element(expandable ? "summary" : "div", null, "summary");
  const description = element("div");
  description.append(element("div", item.name, "title"));
  if (item.spec) description.append(element("span", item.spec, "meta"));
  if (item.state === "out") description.append(element("span", "暂时缺货", "badge"));
  if (item.variants.length > 1) description.append(element("span", "展开规格 ▾", "expand-caption"));
  const amount = element("div", null, "amount");
  if (item.minPrice == null) {
    amount.classList.add("is-text");
    amount.textContent = "待更新";
  } else {
    if (item.maxPrice > item.minPrice) amount.classList.add("is-range");
    amount.setAttribute("aria-label", money(item.minPrice, item.maxPrice) + " 元");
    amount.append(element("span", money(item.minPrice, item.maxPrice, false)));
    const unit = element("span", null, "unit");
    unit.setAttribute("aria-hidden", "true");
    unit.append(element("span", "RMB"), element("span", item.unit || "元"));
    amount.append(unit);
  }
  summary.append(description, amount);
  content.append(summary);

  if (expandable) {
    const details = element("div", null, "variants");
    for (const sku of item.variants) {
      const unavailable = item.state === "out" || sku.inStock === false;
      const label = element("span", sku.name, unavailable ? "variant-unavailable" : "");
      if (unavailable) label.append(" ", element("span", "缺货", "badge"));
      const variant = element("div", null, "variant");
      variant.append(label, element("span", sku.price == null ? "—" : money(sku.price), "amount"));
      details.append(variant);
    }
    if (item.url) {
      const link = element("a", "在安然商城查看 ↗");
      const productId = item.url.match(/^https:\/\/www\.anranego\.com\/#\/goods\/detail\?id=([\w-]+)$/)?.[1];
      link.href = isMobileDevice && productId
        ? "https://m.anranego.com/#/pages/productList/productDetail?id=" + encodeURIComponent(productId)
        : item.url;
      link.target = "_blank";
      link.rel = "noopener";
      details.append(link);
    }
    content.append(details);
  }
  return article;
}

let activeCategory = -1;
for (const [category, name] of [[-1, "全部"], ...categories.entries()]) {
  const button = element("button", name);
  button.type = "button";
  button.dataset.category = category;
  button.addEventListener("click", () => {
    activeCategory = category;
    render();
  });
  filters.append(button);
}

function render() {
  for (const button of filters.querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(Number(button.dataset.category) === activeCategory));
  }
  const keywords = query.value.split(/\s+/u).map(normalized).filter(Boolean);
  byId("clear").hidden = !query.value;
  products.replaceChildren();
  let count = 0;

  for (const [index, title] of categories.entries()) {
    if (activeCategory !== -1 && activeCategory !== index) continue;
    const items = source.items.filter((item) => {
      if (item.category !== index || !["active", "out"].includes(item.state)) return false;
      const haystack = normalized([item.name, item.posterName, item.spec, title,
        ...item.variants.map((sku) => sku.name)].join(" "));
      return keywords.every((keyword) => haystack.includes(keyword));
    });
    if (!items.length) continue;
    count += items.length;
    const section = element("section", null, "category");
    const banner = element("div", null, "banner");
    const heading = element("h2", title, keywords.length ? null : "sr-only");
    heading.id = "category-" + index;
    section.setAttribute("aria-labelledby", heading.id);
    if (!keywords.length) {
      const image = element("img");
      image.src = source.images?.[index] ?? ("images/category-" + index + ".webp");
      image.alt = "";
      image.loading = index === 0 ? "eager" : "lazy";
      image.width = 1500;
      image.height = 1054;
      banner.append(image);
    } else {
      section.classList.add("is-filtered");
    }
    banner.append(heading);
    const list = element("div", null, "items");
    for (const item of items) list.append(rowFor(item));
    section.append(banner, list);
    products.append(section);
  }
  byId("result").textContent = "找到 " + count + " 款商品";
  byId("empty").hidden = count !== 0;
}

if (source?.checkedAt) {
  byId("checked-at").textContent = "商城核验于 " + dateFormatter.format(new Date(source.checkedAt));
}
query.addEventListener("input", render);
query.form.addEventListener("submit", (event) => event.preventDefault());
byId("clear").addEventListener("click", () => {
  query.value = "";
  render();
  query.focus();
});
render();
