from concurrent.futures import ThreadPoolExecutor
import importlib.util, json, time
from pathlib import Path
from urllib.parse import urlencode
loader=importlib.util.spec_from_file_location("mall_sync","mall-sync.py")
mall=importlib.util.module_from_spec(loader)
loader.loader.exec_module(mall)

def fetch(goods_id):
    for attempt in range(2):
        try:
            item=mall.public_response("goods/detail?"+urlencode({"goodsId":goods_id}),{"excludeSkuCodeList":[]})
            if not item or item.get("goodsId")!=goods_id:
                return goods_id,{"error":"详情未返回该商品"}
            skus=[]
            for sku in item.get("goodsSkuList") or []:
                stock=sku.get("skuStock")
                if sku.get("isSale") is False or stock == 0:
                    in_stock=False
                elif isinstance(stock,(int,float)) and stock > 0:
                    in_stock=True
                else:
                    # A negative value is a storefront sentinel, not a zero balance.
                    in_stock=None
                skus.append(dict(name=sku.get("skuName"),price=sku.get("skuPrice"),inStock=in_stock))
            return goods_id,dict(name=item.get("goodsName"),status=item.get("goodsStatus"),
                 isDisplay=item.get("isDisplay"),unit=item.get("meteringUnit"),skus=skus)
        except (OSError,ValueError,KeyError,TypeError) as error:
            if attempt==1:
                return goods_id,{"error":str(error)}
            time.sleep(.75)
        finally:
            time.sleep(.25)

if __name__=="__main__":
    import sys
    entries=json.loads(Path("mall-catalog.json").read_text(encoding="utf-8"))["entries"]
    current_ids = [e["goodsId"] for e in entries]
    web = Path("price-data.js")
    if web.exists():
        snapshot = json.loads(web.read_text(encoding="utf-8").removeprefix("window.PRICE_DATA = ").strip().removesuffix(";"))
        current_ids.extend(i["mallId"] for i in snapshot["items"] if i.get("mallId") and i["state"]!="off")
    ids=list(dict.fromkeys(sys.argv[1:] or current_ids))
    target=Path("mall-details.json")
    data=json.loads(target.read_text(encoding="utf-8")) if target.is_file() else {}
    with ThreadPoolExecutor(max_workers=3) as executor:
        for index,(goods_id,item) in enumerate(executor.map(fetch,ids),1):
            data[goods_id]=item
            if index%15==0 or index==len(ids):
                temp=target.with_suffix(".tmp")
                temp.write_text(json.dumps(data,ensure_ascii=False,indent=2),encoding="utf-8")
                temp.replace(target)
                print(f"{index}/{len(ids)}",flush=True)
