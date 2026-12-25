(norm cancel-meeting
  :description "Either agent cancels a confirmed meeting by naming its time. No reason and no reply is needed.")

(message cancel
  :sender either
  (field slot :type string :format date-time)
  (effect
    (start-instance)
    (end-instance)))
