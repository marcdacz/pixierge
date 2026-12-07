from pathlib import Path
import concurrent.futures, subprocess
root=Path(__file__).parent.parent/'storybook-public/photos'
photos=['photo-1464822759023-fed622ff2c3b','photo-1470770841072-f978cf4d019e','photo-1472396961693-142e6e269027','photo-1441974231531-c6227db76b6e','photo-1500530855697-b586d89ba3ee','photo-1472214103451-9374bd1c798e','photo-1447752875215-b2761acb3c5d','photo-1469474968028-56623f02e42e','photo-1500534314209-a25ddb2bd429','photo-1501785888041-af3ef285b470','photo-1519681393784-d120267933ba','photo-1426604966848-d7adac402bff']
def fetch(item):
 i,p=item
 for suffix,w in [('thumb',480),('full',1800)]:
  target=root/f'{i}-{suffix}.jpg'
  if target.exists(): continue
  subprocess.run(['curl','--fail','--silent','--show-error','--location','--max-time','40',f'https://images.unsplash.com/{p}?auto=format&fit=crop&w={w}&q=80','-o',str(target)],check=True)
 return i
with concurrent.futures.ThreadPoolExecutor(max_workers=6) as pool:
 for i in pool.map(fetch,enumerate(photos)): print('Fixture',i,'downloaded')
