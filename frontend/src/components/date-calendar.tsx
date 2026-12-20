import { useEffect, useState } from "react";
import { Modal, Pressable, Text, View } from "react-native";
import { MaterialDesignIcons } from "@react-native-vector-icons/material-design-icons";
import { useTheme } from "@/src/theme";
import { formatDate } from "@/src/format";

export function TransactionDateField({ value, onChange, label = "Transaction date", testID = "transaction-date-field" }: {
  value: string; onChange: (iso: string) => void; label?: string; testID?: string;
}) {
  const { colors } = useTheme();
  const [open, setOpen] = useState(false);
  return <>
    <View style={{ gap: 6 }}>
      <Text style={{ color: colors.muted, fontSize: 12, fontWeight: "700" }}>{label}</Text>
      <Pressable
        testID={testID}
        onPress={() => setOpen(true)}
        style={{ minHeight: 50, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface, paddingHorizontal: 14, flexDirection: "row", alignItems: "center", gap: 10 }}
      >
        <MaterialDesignIcons name="calendar" size={20} color={colors.brandPrimary} />
        <Text style={{ flex: 1, color: colors.onSurface, fontSize: 15, fontWeight: "700" }}>{formatDate(value + "T12:00:00")}</Text>
        <MaterialDesignIcons name="chevron-down" size={20} color={colors.muted} />
      </Pressable>
    </View>
    <DateCalendar visible={open} initialIso={value} onSelect={onChange} onClose={() => setOpen(false)} />
  </>;
}

export function DateCalendar({ visible, initialIso, onSelect, onClose }: {
  visible: boolean; initialIso: string; onSelect: (iso: string) => void; onClose: () => void;
}) {
  const { colors } = useTheme();
  const [cursor, setCursor] = useState(new Date());
  useEffect(() => {
    if (visible) {
      const d = /^\d{4}-\d{2}-\d{2}$/.test(initialIso) ? new Date(initialIso + "T12:00:00") : new Date();
      setCursor(new Date(d.getFullYear(), d.getMonth(), 1));
    }
  }, [visible, initialIso]);
  const y = cursor.getFullYear(), m = cursor.getMonth();
  const days = new Date(y, m + 1, 0).getDate(), first = new Date(y, m, 1).getDay();
  const cells = Array.from({ length: first + days }, (_, i) => i < first ? null : i - first + 1);
  return <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
    <Pressable onPress={onClose} style={{flex:1,backgroundColor:"rgba(0,0,0,0.45)",justifyContent:"center",padding:20}}>
      <Pressable onPress={(e)=>e.stopPropagation()} style={{backgroundColor:colors.surface,borderRadius:20,padding:18}}>
        <View style={{flexDirection:"row",alignItems:"center",justifyContent:"space-between",marginBottom:12}}>
          <Pressable onPress={()=>setCursor(new Date(y,m-1,1))} style={{padding:8}}><MaterialDesignIcons name="chevron-left" size={26} color={colors.brandPrimary}/></Pressable>
          <Text style={{fontSize:17,fontWeight:"900",color:colors.brandPrimary}}>{cursor.toLocaleString(undefined,{month:"long"})} {y}</Text>
          <Pressable onPress={()=>setCursor(new Date(y,m+1,1))} style={{padding:8}}><MaterialDesignIcons name="chevron-right" size={26} color={colors.brandPrimary}/></Pressable>
        </View>
        <View style={{flexDirection:"row",flexWrap:"wrap"}}>
          {["Su","Mo","Tu","We","Th","Fr","Sa"].map(d=><Text key={d} style={{width:"14.2857%",textAlign:"center",fontSize:11,fontWeight:"800",color:colors.muted,paddingVertical:6}}>{d}</Text>)}
          {cells.map((day,i)=>day==null?<View key={"b"+i} style={{width:"14.2857%",aspectRatio:1}}/>:<Pressable key={day} onPress={()=>{onSelect(y+"-"+String(m+1).padStart(2,"0")+"-"+String(day).padStart(2,"0"));onClose();}} style={{width:"14.2857%",aspectRatio:1,alignItems:"center",justifyContent:"center"}}><Text style={{fontSize:14,fontWeight:"800",color:colors.onSurface}}>{day}</Text></Pressable>)}
        </View>
      </Pressable>
    </Pressable>
  </Modal>;
}
// From-To date selection like Remaining Balance / Reports: two calendar
// boxes, each clearable; both dates inclusive; clear both = all dates.
export function DateRangeFilter({ fromDate, toDate, onChange, testIDPrefix }: {
  fromDate: string; toDate: string;
  onChange: (fromDate: string, toDate: string) => void;
  testIDPrefix: string;
}) {
  const { colors } = useTheme();
  const [target, setTarget] = useState<"from" | "to" | null>(null);
  const box = (which: "from" | "to", label: string, value: string, clear: () => void) => (
    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 48, borderRadius: 12, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surfaceTertiary, paddingHorizontal: 10 }}>
      <Pressable testID={`${testIDPrefix}-${which}-picker`} style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, minHeight: 48 }} onPress={() => setTarget(which)}>
        <MaterialDesignIcons name="calendar" size={18} color={colors.brandPrimary} />
        <View style={{ flex: 1 }}>
          <Text style={{ color: colors.muted, fontSize: 11, fontWeight: "700" }}>{label}</Text>
          <Text style={{ color: colors.onSurface, fontSize: 13, fontWeight: "800" }} numberOfLines={1}>
            {value ? formatDate(value + "T12:00:00") : "All dates"}
          </Text>
        </View>
      </Pressable>
      {!!value && (
        <Pressable testID={`${testIDPrefix}-${which}-clear`} hitSlop={8} onPress={clear}>
          <MaterialDesignIcons name="close-circle" size={17} color={colors.muted} />
        </Pressable>
      )}
    </View>
  );
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      {box("from", "From", fromDate, () => onChange("", toDate))}
      {box("to", "To", toDate, () => onChange(fromDate, ""))}
      <DateCalendar
        visible={target !== null}
        initialIso={target === "to" ? toDate : fromDate}
        onClose={() => setTarget(null)}
        onSelect={(iso) => {
          if (target === "from") onChange(iso, toDate && iso > toDate ? iso : toDate);
          else onChange(fromDate && iso < fromDate ? iso : fromDate, iso);
          setTarget(null);
        }}
      />
    </View>
  );
}
