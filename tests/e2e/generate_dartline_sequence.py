"""Controlled sequential replay from the two upstream public board photographs.

Register the empty photo to the occupied photo. Reveal the three photographed
dart regions individually, rather than teleporting a full visit into one frame.
No customer footage or model predictions are included in these fixtures.
"""
import cv2
import numpy as np
from pathlib import Path

root=Path("tests/media")
empty=cv2.imread(str(root/"board-empty.jpg"))
full=cv2.imread(str(root/"board-three-darts.jpg"))
if empty is None or full is None: raise RuntimeError("Missing upstream photos")
h,w=full.shape[:2]
sift=cv2.SIFT_create(nfeatures=5000)
a,da=sift.detectAndCompute(empty,None)
b,db=sift.detectAndCompute(full,None)
pairs=cv2.BFMatcher().knnMatch(da,db,k=2)
good=[m for m,n in pairs if m.distance<.72*n.distance]
if len(good)<20: raise RuntimeError("Insufficient board registration matches")
H,inliers=cv2.findHomography(np.float32([a[m.queryIdx].pt for m in good]),
    np.float32([b[m.trainIdx].pt for m in good]),cv2.RANSAC,3.0)
if H is None or inliers.sum()<15: raise RuntimeError("Board registration failed")
aligned=cv2.warpPerspective(empty,H,(w,h),borderMode=cv2.BORDER_REPLICATE)
def polygon(coords):
    mask=np.zeros((h,w),np.uint8)
    cv2.fillPoly(mask,[np.int32([(x*w/1248,y*h/1248) for x,y in coords])],255)
    return mask
# Mask the full visible dart cluster; the background is identical in every
# other pixel. The masks follow the three photographed shafts and flights.
cluster=polygon([(585,290),(585,260),(660,222),(710,170),(765,130),(785,60),(825,0),(950,0),(990,95),(1000,200),(865,220),(770,255),(695,300),(650,334),(620,335),(590,321)])
masks=[
 polygon([(590,274),(595,260),(650,237),(704,201),(744,166),(790,124),(806,64),(831,8),(907,0),(948,43),(925,89),(866,112),(811,158),(760,205),(710,237),(646,268),(609,284)]),
 polygon([(585,312),(593,294),(647,253),(685,218),(725,187),(775,142),(798,86),(827,50),(878,50),(925,89),(908,125),(857,155),(797,197),(751,234),(697,264),(619,319),(597,326)]),
 polygon([(632,319),(641,301),(674,263),(704,230),(744,210),(791,201),(830,180),(863,137),(913,125),(977,143),(985,179),(956,201),(913,209),(860,204),(814,222),(770,239),(720,266),(657,326),(638,334)])
]
union=cluster.copy()
for m in masks: union=cv2.bitwise_or(union,m)
alpha=cv2.GaussianBlur(union.astype(np.float32)/255,(9,9),0)[...,None]
base=(full*(1-alpha)+aligned*alpha).astype(np.uint8)
# Keep native camera geometry and resolution of the independently labelled
# upstream photo. Added padding changes inference scale and wire accuracy.
def save(name,im):
    cv2.imwrite(str(root/f"dartline-sequence-{name}.jpg"),im,[cv2.IMWRITE_JPEG_QUALITY,97])
save("0",base)
revealed=np.zeros_like(union)
for i,m in enumerate(masks,1):
    revealed=cv2.bitwise_or(revealed,m)
    if i==3:
        save(str(i),full)
        continue
    alpha=cv2.GaussianBlur(revealed.astype(np.float32)/255,(5,5),0)[...,None]
    save(str(i),(full*alpha+base*(1-alpha)).astype(np.uint8))
print("Sequential public-photo fixtures generated; registration inliers:",int(inliers.sum()))

# Separate controlled low-shadow replay of the same labelled dart photos.
# Do not change coordinates or labels. Compress shadow contrast, while
# leaving midtones and cream beds nearly unchanged.
lut=np.arange(256,dtype=np.float32)
lut[:110]=lut[:110]*(0.70+0.30*lut[:110]/110)
lut=np.rint(lut).astype(np.uint8)
for i in range(4):
    im=cv2.imread(str(root/f"dartline-sequence-{i}.jpg"))
    cv2.imwrite(str(root/f"dartline-dark-{i}.jpg"),cv2.LUT(im,lut),[cv2.IMWRITE_JPEG_QUALITY,97])

# Controlled camera drift and compression replay: vary exposure/translation
# independently at each throw. Still the SAME labelled photographed darts,
# not an independent real-world accuracy dataset.
for i,(dx,dy,gain,offset) in enumerate([(0,0,1.0,0),(3,-2,.94,5),(-2,3,1.04,-3),(2,1,.97,4)]):
    im=cv2.imread(str(root/f"dartline-sequence-{i}.jpg"))
    im=cv2.warpAffine(im,np.float32([[1,0,dx],[0,1,dy]]),(im.shape[1],im.shape[0]),borderMode=cv2.BORDER_REPLICATE)
    im=np.clip(im.astype(np.float32)*gain+offset,0,255).astype(np.uint8)
    cv2.imwrite(str(root/f"dartline-drift-{i}.jpg"),im,[cv2.IMWRITE_JPEG_QUALITY,82])
