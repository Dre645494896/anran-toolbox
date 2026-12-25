from datetime import datetime
import json, time, urllib.request
from pathlib import Path

MALL = "https://www.anranego.com"
PREFIX = MALL + "/api/mall-app-pc-pm/app/pc/pm/openapi/"
COLUMNS = (
    "goodsId", "goodsName", "goodsCode", "brandName", "categoryName", "goodsType",
    "versionId", "meteringUnit", "goodsStatus", "isInStock", "isMoreSku",
    "highestPrice", "lowestPrice", "price", "coverUrl",
)

def public_response(path, body):
    req = urllib.request.Request(
        PREFIX + path, data=json.dumps(body, separators=(",", ":")).encode(),
        headers={"Content-Type":"application/json", "Origin":MALL, "Referer":MALL + "/"},
    )
    with urllib.request.urlopen(req, timeout=25) as response:
        result = json.load(response)
    if result.get("code") != 0:
        raise ValueError(f"商城响应异常：{result.get('message', result.get('code'))}")
    return result["data"]

def catalog():
    entries, page = {}, 1
    while True:
        data = public_response("goods/page", dict(memberId="", orderType="REPURCHASE,RETAIL,ADDITIONAL_PURCHASE,FIRST_PURCHASE",
            curPageNo=page, pageSize=20, orderField=None, order=None, keyword="", brandId="", instanceId="",
            categoryIdList=[], childrenCategoryList=[]))
        for item in data["list"]:
            entries[item["goodsId"]] = {key:item.get(key) for key in COLUMNS}
        if page >= data["totalPage"]:
            if len(entries) != data["total"]:
                raise ValueError(f"商品目录发生变化，读取 {len(entries)} 条，商城报告 {data['total']} 条")
            return list(entries.values())
        page += 1
        time.sleep(.25)

if __name__ == "__main__":
    entries = catalog()
    target = Path("mall-catalog.json")
    temp = target.with_suffix(".tmp")
    temp.write_text(json.dumps(dict(checkedAt=datetime.now().astimezone().isoformat(timespec="seconds"), entries=entries), ensure_ascii=False, indent=2),encoding="utf-8")
    temp.replace(target)
    print(len(entries))
