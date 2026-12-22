# Made-up demo data for AXSYS (people, cards, groups, a few days of events).
# Every name is invented, emails are @example.com and phone numbers are from
# ACMA's list of numbers reserved for fiction. Run by tools/demo/up.sh.
import random, datetime, json
random.seed(7)
out=[]; w=out.append
w("USE axsys;")
# Boards and doors: rename the seed board, add a second one.
w("UPDATE devices SET name='Main Building', status='online', last_seen=NOW() WHERE id=1;")
w("INSERT INTO devices (id,name,ip,type,door_count,status,serial_number,last_seen) VALUES (2,'Car Park & Pool','192.168.1.202','C3-400',4,'online','DGD0000000000000002',NOW()),(3,'Garden Gate','192.168.1.203','C3-200',2,'offline','DGD0000000000000003',NOW() - INTERVAL 3 HOUR);")
w("INSERT INTO doors (id,name,device_id,door_number) VALUES (5,'Pool Gate',2,1),(6,'Gym',2,2),(7,'Car Park Entry',2,3),(8,'Bin Room',2,4),(9,'Garden Gate',3,1),(10,'Bike Store',3,2);")
w("INSERT INTO departments (id,name,prefix,zk_number) VALUES (4,'Residents','RES',4);")
# Access groups
groups=[(1,'Residents','All residents, every day','emerald',1,[1,2,3,5,6,7,9,10]),
        (2,'Staff','Building and pool staff','indigo',2,[1,2,3,4,5,6,7,8,9,10]),
        (3,'Contractors','Daytime contractors','rose',4,[1,2,4,8]),
        (4,'Pool & Gym','Leisure facilities','sky',3,[5,6])]
for gid,n,d,c,s,doors in groups:
    w(f"INSERT INTO access_groups (id,name,description,color,schedule_id) VALUES ({gid},'{n}','{d}','{c}',{s});")
    for door in doors: w(f"INSERT INTO access_group_doors (group_id,door_id) VALUES ({gid},{door});")
first=["Olivia","Liam","Ava","Noah","Mia","Leo","Isla","Jack","Chloe","Oliver","Grace","Henry","Zoe","Lucas","Ruby","Ethan","Amelia","Max","Sophie","Archie","Ella","Harrison","Lily","Charlie","Willow","Hugo","Matilda","Theo","Evie","Oscar","Harper","Sebastian","Aria","Finn","Ivy","Mason","Layla","Elijah","Sienna","Arlo"]
last=["Nguyen","Smith","Patel","Brown","Wilson","Taylor","Anderson","Thomas","Kelly","Martin","Chen","Walker","Harris","Lewis","Young","King","Wright","Scott","Green","Baker","Adams","Hill","Campbell","Mitchell","Roberts","Carter","Phillips","Evans","Turner","Torres","Parker","Collins","Edwards","Stewart","Morris","Murphy","Cook","Rogers","Lee","Reed"]
# Numbers from ACMA's list reserved for fiction; reused, never real subscribers.
FICTION=['0491570006','0491570156','0491570157','0491570158','0491570159','0491570110','0491570313','0491570737']
people=[]
for i,(f,l) in enumerate(zip(first,last), start=1):
    dept = 4 if i<=30 else (2 if i<=35 else 3)
    pref = {4:'RES',2:'STF',3:'CON'}[dept]
    uid=f"{pref}{i:04d}"; appt=f"Unit {random.randint(1,48)}" if dept==4 else ''
    active = 0 if i in (13,27) else 1
    w(f"INSERT INTO persons (id,uid,pin,first_name,last_name,appt,phone,email,dept_id,active) VALUES ({i},'{uid}',{400+i},'{f}','{l}','{appt}','{FICTION[i % len(FICTION)]}','{f.lower()}.{l.lower()}@example.com',{dept},{active});")
    g = [1] if dept==4 else ([2] if dept==2 else [3])
    if dept==4 and random.random()<0.4: g.append(4)
    for gg in g: w(f"INSERT INTO person_groups (person_id,group_id) VALUES ({i},{gg});")
    people.append((i,f"{f} {l}",uid,g))
tok=0; cards={}
for pid,name,uid,g in people:
    for k in range(1 if random.random()<0.7 else 2):
        tok+=1; num=str(random.randint(1000000,16000000)); cards.setdefault(pid,[]).append(num)
        typ='fob' if k else 'card'; status = 'lost' if tok in (9,33) else ('suspended' if tok==21 else 'active')
        exp = "'2027-06-30'" if pid>35 else 'NULL'
        w(f"INSERT INTO tokens (id,person_id,pin,type,label,number,status,issued_date,expiry_date) VALUES ({tok},{pid},{1000+tok},'{typ}','{'Key fob' if k else 'Card'}','{num}','{status}','2026-0{random.randint(1,9)}-1{random.randint(0,9)}',{exp});")
        for gg in g: w(f"INSERT INTO card_groups (token_id,group_id) VALUES ({tok},{gg});")
doors={1:('Front Door',1),2:('Back Door',1),3:('Car Park Gate',1),4:('Plant Room',1),5:('Pool Gate',2),6:('Gym',2),7:('Car Park Entry',2),8:('Bin Room',2),9:('Garden Gate',3),10:('Bike Store',3)}
gdoors={gid:set(d) for gid,_,_,_,_,d in groups}
now=datetime.datetime.now().replace(second=0,microsecond=0)
evs=[]
for n in range(420):
    t=now-datetime.timedelta(minutes=random.randint(1,4*24*60))
    if 0<t.hour<6 and random.random()<0.8: continue
    r=random.random(); pid,name,uid,g=random.choice(people)
    allowed=set().union(*[gdoors[x] for x in g])
    if r<0.06:
        d=random.choice(list(doors)); evs.append((t,'Unregistered Card',d,None,None,None,str(random.randint(1000000,16000000)),0,1))
    elif r<0.13:
        d=random.choice([x for x in doors if x not in allowed] or [4]); evs.append((t,'Access Denied',d,pid,name,uid,random.choice(cards[pid]),0,0))
    elif r<0.22:
        d=random.choice([1,2,3,7]); evs.append((t,'Door Opened (button/remote)',d,None,None,None,None,0,0))
    elif r<0.24:
        d=random.choice([2,4,8]); evs.append((t,'Door Held Open',d,None,None,None,None,1,0))
    else:
        d=random.choice(sorted(allowed)); evs.append((t,'Access Granted',d,pid,name,uid,random.choice(cards[pid]),0,0))
q=lambda v: 'NULL' if v is None else "'"+str(v).replace("'","''")+"'"
for t,typ,d,pid,name,uid,card,alarm,unk in sorted(evs):
    w(f"INSERT INTO events (event_type,door_id,door_name,person_id,person_name,person_uid,card_number,is_alarm,is_unknown,device_id,ts) VALUES ('{typ}',{d},{q(doors[d][0])},{q(pid)},{q(name)},{q(uid)},{q(card)},{alarm},{unk},{doors[d][1]},'{t:%Y-%m-%d %H:%M:%S}');")
# Per-person door rules (on top of groups): what Personnel's Access column counts.
for pid,name,uid,g in people:
    rules = []
    if 2 in g: rules = [(4,1),(8,1)]            # staff: plant room, bin room, any time
    elif 3 in g: rules = [(4,4)]                # contractors: plant room, contractor hours
    elif pid % 3 == 0: rules = [(10,1)]         # some residents: bike store
    for door,sched in rules:
        w(f"INSERT INTO access_rules (person_id,door_id,schedule_id) VALUES ({pid},{door},{sched});")
w("INSERT INTO sys_users (username,password,full_name,role,email) SELECT 'sam', password, 'Sam Operator', 'Operator', 'sam@example.com' FROM sys_users WHERE username='admin';")
print("\n".join(out))
