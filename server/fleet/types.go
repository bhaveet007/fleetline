package fleet

const (
	kPlaced = iota + 1
	kPing
	kPicked
	kDelivered
	kDecided
	kCancelled
	kGone
)
const (
	stIdle = iota
	stToStore
	stAtStore
	stToDrop
	stAtDoor
)
const (
	Waiting = iota
	Assigned
	Picked
	Delivered
	Cancelled
)

type Job struct {
	O     int `json:"o"`
	Store int `json:"store"`
	Drop  int `json:"drop"`
	Ready int `json:"ready"`
}

type Ev struct {
	K       int     `json:"k"`
	C       int     `json:"c"`
	O       int     `json:"o"`
	Seq     int     `json:"seq"`
	N       int     `json:"n"`
	X       int     `json:"x"`
	Y       int     `json:"y"`
	St      int     `json:"st"`
	Eta     int     `json:"eta"`
	T       int     `json:"t"`
	Store   int     `json:"store"`
	Drop    int     `json:"drop"`
	Ready   int     `json:"ready"`
	Promise int     `json:"promise"`
	Owner   string  `json:"owner"`
	At      float64 `json:"at"` // wall clock, for latency only
}

type inbox struct {
	On  bool `json:"on"`
	Job Job  `json:"job"`
}

// Device is the rider's phone and bike: ground truth the dispatcher only learns through events.
type Device struct {
	ID      int     `json:"id"`
	From    int     `json:"from"`
	Node    int     `json:"node"`
	Edge    int     `json:"edge"`
	Prog    int     `json:"prog"`
	Path    []int   `json:"path"`
	Stage   int     `json:"stage"`
	Wait    int     `json:"wait"`
	Carry   *Job    `json:"carry"`
	Next    *Job    `json:"next"`
	Seq     int     `json:"seq"`
	Idle    int     `json:"idle"`
	Inbox   []inbox `json:"inbox"`
	Outbox  []Ev    `json:"outbox"`
	Offline bool    `json:"offline"`
}

// Courier is what the dispatcher believes about a rider.
type Courier struct {
	ID    int    `json:"id"`
	X     int    `json:"x"`
	Y     int    `json:"y"`
	Node  int    `json:"node"`
	Stage int    `json:"stage"`
	EtaAt int    `json:"etaAt"`
	Carry int    `json:"carry"`
	Next  int    `json:"next"`
	Seen  int    `json:"seen"`
	Lost  bool   `json:"lost"`
	Top   int    `json:"top"`
	Win   uint32 `json:"win"`
}

type Decision struct {
	ID       int    `json:"id"`
	T        int    `json:"t"`
	O        int    `json:"o"`
	C        int    `json:"c"`
	From     int    `json:"from"`
	Kind     string `json:"kind"`
	Why      string `json:"why"`
	N        int    `json:"n"`
	FreeIn   int    `json:"freeIn"`
	Ride     int    `json:"ride"`
	Slack    int    `json:"slack"`
	Alt      int    `json:"alt"`
	AltBy    int    `json:"altBy"`
	Near     int    `json:"near"`
	NearRide int    `json:"nearRide"`
	NearFor  int    `json:"nearFor"`
}

type Order struct {
	ID      int    `json:"id"`
	Store   int    `json:"store"`
	Drop    int    `json:"drop"`
	Placed  int    `json:"placed"`
	Ready   int    `json:"ready"`
	Promise int    `json:"promise"`
	Owner   string `json:"owner"`
	Status  int    `json:"status"`
	Courier int    `json:"courier"`
	Pinned  bool   `json:"pinned"`
	Hold    bool   `json:"hold"`
	Eta     int    `json:"eta"`
	Risk    int    `json:"risk"`
	Done    int    `json:"done"`
}

type Trail struct {
	T int `json:"t"`
	K int `json:"k"`
	C int `json:"c"`
}

type Counters struct {
	Placed     int `json:"placed"`
	Delivered  int `json:"delivered"`
	OnTime     int `json:"onTime"`
	DoorMs     int `json:"doorMs"`
	Cancelled  int `json:"cancelled"`
	Applied    int `json:"applied"`
	Dup        int `json:"dup"`
	LateEv     int `json:"lateEv"`
	Dead       int `json:"dead"`
	Shed       int `json:"shed"`
	Batches    int `json:"batches"`
	CmpBatches int `json:"cmpBatches"`
	CmpWins    int `json:"cmpWins"`
	CmpGreedy  int `json:"cmpGreedy"`
	CmpMatch   int `json:"cmpMatch"`
	Moved      int `json:"moved"`
	Cmds       int `json:"cmds"`
	CmdErr     int `json:"cmdErr"`
	Conflicts  int `json:"conflicts"`
}

type Faults struct {
	Dup     int `json:"dup"`
	Delay   int `json:"delay"`
	Corrupt int `json:"corrupt"`
	Burst   int `json:"burst"`
}

type netMsg struct {
	Due int `json:"due"`
	Ev  Ev  `json:"ev"`
}
type timed struct {
	Z     int `json:"z"`
	Until int `json:"until"`
}
type stored struct {
	ID string        `json:"id"`
	R  CommandResult `json:"r"`
}

type State struct {
	Seed         int             `json:"seed"`
	Tick         int             `json:"tick"`
	Policy       string          `json:"policy"`
	Demand       int             `json:"demand"`
	RDemand      Rng             `json:"rDemand"`
	RNet         Rng             `json:"rNet"`
	RDevice      Rng             `json:"rDevice"`
	NextOrder    int             `json:"nextOrder"`
	NextDecision int             `json:"nextDecision"`
	Devices      []Device        `json:"devices"`
	Couriers     []Courier       `json:"couriers"`
	Orders       []*Order        `json:"orders"`
	Archive      []*Order        `json:"archive"`
	Taken        map[int]int     `json:"taken"`
	Net          []netMsg        `json:"net"`
	Log          Log             `json:"log"`
	Dispatch     Group           `json:"dispatch"`
	Timeline     Group           `json:"timeline"`
	Conflating   bool            `json:"conflating"`
	Pending      []*Ev           `json:"pending"`
	Heard        []int           `json:"heard"` // newest second applied from each partition
	Closed       []int           `json:"closed"`
	Rain         []timed         `json:"rain"`
	Offline      []timed         `json:"offline"`
	Faults       Faults          `json:"faults"`
	Counters     Counters        `json:"counters"`
	Decisions    []Decision      `json:"decisions"`
	Trails       map[int][]Trail `json:"trails"`
	Dirty        string          `json:"dirty"`
	Results      []stored        `json:"results"`
}

type Session struct {
	Role string `json:"role"`
	Sub  string `json:"sub"`
}

// Command is every request that changes the city. Only the fields for its type are read.
type Command struct {
	Type    string `json:"type"`
	X       int    `json:"x,omitempty"`
	Y       int    `json:"y,omitempty"`
	Order   int    `json:"order,omitempty"`
	Courier int    `json:"courier,omitempty"`
	Edge    int    `json:"edge,omitempty"`
	Open    bool   `json:"open,omitempty"`
	Zone    int    `json:"zone,omitempty"`
	On      bool   `json:"on,omitempty"`
	Online  bool   `json:"online,omitempty"`
	Dup     int    `json:"dup,omitempty"`
	Delay   int    `json:"delay,omitempty"`
	Corrupt int    `json:"corrupt,omitempty"`
	Worker  int    `json:"worker,omitempty"`
	Running bool   `json:"running,omitempty"`
}

type Request struct {
	ID  string  `json:"id"`
	By  Session `json:"by"`
	Cmd Command `json:"cmd"`
}

type CommandResult struct {
	OK       bool   `json:"ok"`
	Code     string `json:"code,omitempty"`
	Message  string `json:"message,omitempty"`
	Order    int    `json:"order,omitempty"`
	Affected int    `json:"affected"`
}
