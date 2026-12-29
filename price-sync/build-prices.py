import base64
import csv
import json
import mimetypes
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

CATEGORIES = ["电子科技","安然健康家","功能纺织","保健食品","健康食品","养颜护肤","家居生活"]
MALL_CATEGORIES = {
    "电子系列":0, "安然健康家":1, "功能服饰系列":2, "护身系列":2, "床品系列":2,
    "保健食品系列":3, "健康食品系列":4, "食品系列":4, "护肤系列":5,
    "个人护理系列":6, "家居清洁系列":6, "卫生护理系列":6,
}
BRANDS = ("安然纳宜","安然众合牌","安然众合","安然宜生","安然健康家","安然","慕瑟","纳神")
ALIASES = {
    5:("纳米负氧离子多效乳胶漆-5桶装","原图经济家装，核对商城为同款5桶装"),
    18:("纳米舒柔形体服","原图标2024版，商城同名款公开规格为XXXL"),
    85:("安然众合牌多种维生素矿物质片","原图带「新」，商城名称不同"),
    96:("天萃百龄人参酒","原图标单瓶，商城销售规格为1瓶"),
    99:("安然众合参命源100人参饮品","原图标2025升级，商城名称省略版本"),
    100:("安然众合复合益生菌粉（即食型）","商城名称包含「粉」；原图菌数和克重另见包装"),
    103:("百合枇杷叶蛹虫草压片糖果","商城名称细化为「蛹虫草」"),
    110:("安然众合清畅套装","原图标2024升级，商城名称省略版本；套内组合以商品页为准"),
    114:("慕瑟参萃 焕肤精华液","商城可核对主商品；原图体验装赠品待确认"),
    135:("果蔬餐具洗洁精","商城名称省略品牌与「浓缩」，同为该品类对应商品"),
    140:("负离子卫生巾日用装（6包）","保留日用及6包包装对应关系"),
    141:("负离子卫生巾夜用装（6包）","保留夜用及6包包装对应关系"),
    142:("负离子卫生巾护垫装（6包）","保留护垫及6包包装对应关系"),
}
UNRESOLVED = {
    17:"搜索「纳米精灵T恤衫」和「精灵T恤」均无结果。普通男女T恤与原图名称不同。",
    24:"搜索「纳米健康男平角内裤」有蓝色款，未找到原图的肤色款。",
    37:"搜索「纳米健康女内裤」有黑色款，未找到原图的肤色款。",
    45:"搜索「能量弹力男套装」和「能量弹力」均无结果。商城有同价的纳米健康男套装，原图另列该商品。",
}
OFF_STATUS={"OFF_SALE","OFF_SHELF","UNSHELVED"}

def key(value):
    return re.sub(r"[^\da-z\u4e00-\u9fff]", "", unicodedata.normalize("NFKC",value or "").lower())

def unbrand(value):
    name=key(value)
    return next((name[len(brand):] for brand in BRANDS if name.startswith(brand)),name)

def load(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))

def atomic_write(path,text,encoding="utf-8"):
    dest=Path(path)
    tmp=dest.with_suffix(dest.suffix+".tmp")
    tmp.write_text(text,encoding=encoding)
    tmp.replace(dest)

def old_rows():
    data=Path("price-data.js")
    if not data.exists():
        return {}
    text=data.read_text(encoding="utf-8")
    old=json.loads(text.removeprefix("window.PRICE_DATA = ").strip().removesuffix(";"))
    return {row["id"]:row for row in old["items"]}

def find_match(row, by_exact, by_core):
    alias=ALIASES.get(row["id"])
    if alias:
        options=by_exact[key(alias[0])]
        return (options[0], "别名对照", alias[1]) if len(options)==1 else (None,"","商城别名未见唯一匹配")
    name=row["name"]
    direct=by_exact[key(name)]
    if len(direct)==1:
        return direct[0],"名称对应",""
    options=by_core[unbrand(name)]
    if len(options)==1:
        return options[0],"去品牌前缀对应",""
    return None,"",UNRESOLVED.get(row["id"],"公开目录未见唯一对应")

def price(value):
    return value if isinstance(value,(int,float)) and not isinstance(value,bool) and value>0 else None

def sku_sizes(value):
    normalized=unicodedata.normalize("NFKC",value or "").upper()
    return set(re.findall(r"(?<![A-Z])(?:XXXXL|XXXL|XXL|XL|L|M|S)(?![A-Z])",normalized))

def public_item(row, mall, detail, old, checked_at):
    row_id=row["id"]
    state="pending"
    variants=[]
    url=None
    low=high=None
    last=None
    spec=row["spec"]
    mall_id=mall["goodsId"] if mall else (old or {}).get("mallId")
    mall_name=detail.get("name") or (mall["goodsName"] if mall else (old or {}).get("mallName"))
    unit=detail.get("unit") or (mall or {}).get("meteringUnit") or (old or {}).get("unit")
    if (detail.get("isDisplay") is False or detail.get("status") in OFF_STATUS or (mall or {}).get("goodsStatus") in OFF_STATUS
            or (not mall and (old or {}).get("state")=="off")):
        state="off"
    elif mall:
        url=f"https://www.anranego.com/#/goods/detail?id={mall_id}"
        low=price(mall["lowestPrice"]) or price(mall["price"])
        high=price(mall["highestPrice"]) or low
        variants=[dict(sku,price=price(sku.get("price"))) for sku in detail.get("skus",[]) if sku.get("name")]
        if low and not ((high>low or mall.get("isMoreSku") is True) and not any(sku["price"] is not None for sku in variants)):
            all_unavailable=bool(variants) and all(sku["inStock"] is False for sku in variants)
            state="out" if mall["isInStock"] is False or all_unavailable else "active"
            last=checked_at
        if row["category"]==2 and variants and all(sku_sizes(v["name"]) or v["name"]=="均码" for v in variants):
            spec=" / ".join(dict.fromkeys(v["name"] for v in variants))
        elif not spec and detail.get("unit"):
            spec="销售单位 · "+detail["unit"]
    if state=="pending":
        recent=old or {}
        low=recent.get("minPrice") or row.get("posterPrice")
        high=recent.get("maxPrice") or low
        variants=recent.get("variants",[])
        last=recent.get("checkedAt")
        url=recent.get("url")
    return dict(id=row_id,category=row["category"],name=mall_name or row["name"],posterName=row["name"],
       spec=spec,unit=unit,minPrice=low,maxPrice=high,state=state,checkedAt=last,variants=variants,
       mallId=mall_id,mallName=mall_name,url=url)

def spec_evidence(row,detail):
    source=row["spec"]
    skus=[s["name"] for s in detail.get("skus",[]) if s.get("name")]
    if not skus:
        return "商城规格未核实"
    if not source:
        return "原图未列规格；读取到商城规格"
    source_sizes=sku_sizes(source)
    mall_sizes=set().union(*(sku_sizes(s) for s in skus))
    if source_sizes and mall_sizes:
        return "尺码一致" if source_sizes==mall_sizes else "商城列出的尺码与原图不同"
    if key(source) in {key(s) for s in skus}:
        return "规格文字一致"
    if "5桶" in source and "5桶" in detail.get("name",""):
        return "包装数量一致"
    if "6包" in source and "6包" in detail.get("name",""):
        return "包装数量一致"
    if set(re.findall(r"\d{2}-\d{2}",source)) and set(re.findall(r"\d{2}-\d{2}",source))==set(skus):
        return "尺码一致"
    return "已取得商城SKU；原图细项与商城SKU口径不同，详见商品页"

def build(*, snapshot_only=False):
    catalog=load("mall-catalog.json")
    checked_at=catalog["checkedAt"]
    details=load("mall-details.json")
    poster=load("poster-products.json")
    previous=old_rows()
    exact,core=defaultdict(list),defaultdict(list)
    catalog_by_id={entry["goodsId"]:entry for entry in catalog["entries"]}
    for entry in catalog["entries"]:
        exact[key(entry["goodsName"])].append(entry)
        core[unbrand(entry["goodsName"])].append(entry)
    items=[]
    audit=[]
    linked=set()
    for row in poster:
        previous_row=previous.get(row["id"],{})
        known=catalog_by_id.get(previous_row.get("mallId"))
        if known and previous_row.get("checkedAt"):
            mall,method,note=known,"已核对的商城商品编号",""
        else:
            mall,method,note=find_match(row,exact,core)
        goods_id=mall["goodsId"] if mall else previous_row.get("mallId")
        detail=details.get(goods_id,{})
        item=public_item(row,mall,detail,previous_row,checked_at)
        items.append(item)
        if goods_id:
            linked.add(goods_id)
        if mall:
            same=item["minPrice"]==item["maxPrice"]==row["posterPrice"]
            price_result="一致" if same and item["state"]!="pending" else "需复核"
            mall_price=mall["lowestPrice"]
            match_state="已对应"
            if item["state"]=="off":
                match_state="确认下架"
            sku_values=" | ".join(f'{s["name"]} ¥{s["price"]:g}' for s in item["variants"] if s["price"] is not None)
            spec_result=spec_evidence(row,detail)
        else:
            match_state="确认下架" if item["state"]=="off" else "待确认"
            price_result="待确认"
            mall_price=""
            sku_values=""
            spec_result="待确认"
        audit.append([row["id"],CATEGORIES[row["category"]],row["name"],row["spec"],row["posterPrice"],match_state,
              method,item["mallName"] or "",mall_price,price_result,sku_values,spec_result,
              {"active":"商城在售","out":"暂时缺货","off":"已下架","pending":"待确认"}[item["state"]],
              item["url"] or "",note,checked_at])

    # Keep the original category placement for poster rows, including items shown in two sections.
    # Add public catalog products only from storefront categories with a defined poster category.
    for mall in catalog["entries"]:
        goods_id=mall["goodsId"]
        category=MALL_CATEGORIES.get(mall["categoryName"])
        if goods_id in linked or category is None:
            continue
        row=dict(id=goods_id,category=category,name=mall["goodsName"],spec="",posterPrice=None)
        items.append(public_item(row,mall,details.get(goods_id,{}),previous.get(goods_id),checked_at))

    active_ids = {item["id"] for item in items}
    for item_id, old_item in previous.items():
        if not isinstance(item_id,str) or item_id in active_ids:
            continue
        state = "off" if details.get(item_id,{}).get("status") in OFF_STATUS or old_item["state"] == "off" else "pending"
        items.append(dict(old_item,state=state))

    save_web_data(checked_at, items, snapshot_only=snapshot_only)
    audit_path=Path("逐项核验.csv")
    temp=audit_path.with_suffix(".tmp")
    with temp.open("w",encoding="utf-8-sig",newline="") as file:
        writer=csv.writer(file)
        writer.writerow(["原图序号","原图品类","原图名称","原图规格","原图售价（元）","核验结果","匹配方式",
            "商城名称","商城公开起价（元）","价格核验","商城可售SKU与售价","规格核验","状态","商城链接","备注","核验时间"])
        writer.writerows(audit)
    temp.replace(audit_path)
    print("Poster audit:",len(audit),dict(Counter(r[5] for r in audit)))
    print("Price comparison:",dict(Counter(r[9] for r in audit)))
    print("Page products:",len(items),dict(Counter(p["state"] for p in items)))

def save_web_data(checked_at,items, *, snapshot_only=False):
    data=dict(checkedAt=checked_at,items=items)
    to_script=lambda v: "window.PRICE_DATA = "+json.dumps(v,ensure_ascii=False).replace("<","\\u003c")+";\n"
    atomic_write("price-data.js",to_script(data))
    if snapshot_only:
        return

    def embedded(name):
        media_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
        return f"data:{media_type};base64,"+base64.b64encode(Path(name).read_bytes()).decode("ascii")

    page=Path("index.html").read_text(encoding="utf-8-sig")
    style=Path("styles.css").read_text(encoding="utf-8-sig")
    font_asset="fonts/source-han-sans-sc.woff2"
    style=style.replace(f'url("{font_asset}")',f'url("{embedded(font_asset)}")')
    code=Path("app.js").read_text(encoding="utf-8-sig")
    data["images"]=[embedded(f"images/category-{index}.webp") for index in range(len(CATEGORIES))]
    page=page.replace('<link rel="stylesheet" href="styles.css">',f"<style>{style}</style>")
    page=page.replace('  <script src="price-data.js" defer></script>\n',"")
    page=page.replace('  <script src="app.js" defer></script>\n',"")
    for asset in ("images/brand-display.webp","images/shop-qr.webp"):
        page=page.replace(f'src="{asset}"',f'src="{embedded(asset)}"')
    font_license=Path("fonts/OFL.txt")
    if font_license.exists():
        page=page.replace("</head>","<!--\n"+font_license.read_text(encoding="utf-8-sig")+"\n-->\n</head>")
    page=page.replace("</body>",f"<script>{to_script(data)}{code}</script>\n</body>")
    atomic_write("安然纳米产品价格表.html",page)

def mark_pending():
    web=Path("price-data.js")
    if not web.exists():
        return
    old=json.loads(web.read_text(encoding="utf-8").removeprefix("window.PRICE_DATA = ").strip().removesuffix(";"))
    save_web_data(old["checkedAt"],[dict(item,state="pending") if item["state"]!="off" else item for item in old["items"]])

if __name__=="__main__":
    if sys.argv[1:]==["--mark-pending"]:
        mark_pending()
    else:
        build(snapshot_only=sys.argv[1:]==["--snapshot-only"])
